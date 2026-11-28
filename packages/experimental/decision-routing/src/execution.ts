/**
 * Anonymized Decision input for host-triggered execution-label routing.
 *
 * The Decision chooses only between the `strong` and `cheap` execution labels.
 * This module bounds the pending tool batch and the observed evidence into one
 * natively representable state, renders it with every known executor identity
 * replaced by one placeholder, builds the two-label question, and maps the
 * native answer back to a label. It never receives a provider, model, effort,
 * credential, endpoint, host configuration object, or raw routing log.
 *
 * Missing task facts are input fields, not trigger rules: an unstated objective,
 * an unknown scope, and an undeclared acceptance entry are serialized as null or
 * as an explicit unknown, so the Decision — not the host — decides whether the
 * evidence is enough to hand the work to a cheaper executor.
 *
 * @module @deepseek-ai/dsh-decision-routing/execution
 */

import { createHash } from 'node:crypto'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { boundedState, readChoiceAnswer, type NativeChoiceQuestion, type NativeDecisionResult } from './alibaba.ts'
import { REPOSITORY_SCOPE } from './delegation.ts'
import type { SessionSignals } from './signals.ts'
import { isMutatingTool, workspaceRelative } from './signals.ts'
import type { DecisionSegmentRequest, ExecutionLabel, ExecutionLabels } from './types.ts'

/** Native Choice question key carrying the execution-label answer. */
export const EXECUTION_QUESTION = 'execution'

/** The label that keeps the work with the running parent Agent. */
export const STRONG_LABEL = 'strong'

/** The label that suspends the parent and starts the configured cheap executor. */
export const CHEAP_LABEL = 'cheap'

/** Uniform replacement for a known executor identity inside Decision-visible text. */
export const EXECUTION_IDENTITY_PLACEHOLDER = '[executor]'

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

/** One pending tool call the host has not dispatched yet. */
export interface PendingCall {
  /** Call identity from the parent model response. */
  readonly callId: string
  /** Tool the parent asked to run. */
  readonly tool: string
  /** Repository-relative paths the call targets; empty when it names none. */
  readonly paths: readonly string[]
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

/** One observed code fact and the source it came from. */
export interface ExecutionObservation {
  /** Tool name plus the path or command category the outcome named. */
  readonly source: string
  /** Whitelisted outcome facts: status, error code, test counts. */
  readonly fact: string
}

/** Verification entry available for the pending work, and what it covers. */
export interface ExecutionAcceptance {
  /** Command line the host can run, or null when the parent declared none. */
  readonly command: string | null
  /** Where the command came from; `none` means the host cannot verify a result. */
  readonly source: 'parent_declaration' | 'none'
  /** Exactly what a pass and a failure would and would not establish. */
  readonly coverage: string
}

/** Remaining host budgets reported to the Decision as execution state. */
export interface ExecutionResources {
  /** Cheap segments this task run may still start; null when the configuration sets no cap. */
  readonly remainingSegments: number | null
  /** Execution-label decisions this task run may still spend. */
  readonly remainingDecisions: number
}

/** Everything one execution-label decision is built from, before anonymization. */
export interface ExecutionEvidence {
  /** Accepted task text, bounded again by `maxStateBytes` when the state is built. */
  readonly task: string
  /** Current behavior goal in the parent's own words; null when no source stated one. */
  readonly objective: string | null
  /** Which parent-visible source stated the objective; `none` when no source did. */
  readonly objectiveSource: 'todo_plan' | 'assistant_statement' | 'assistant_reasoning' | 'none'
  /** Relevant user requirements beyond the task text itself. */
  readonly requirements: readonly string[]
  /** Observed code facts with their sources, newest last. */
  readonly observations: readonly ExecutionObservation[]
  /** Inputs the parent already read for this work. */
  readonly dependencies: readonly string[]
  /** Known unknowns: repeated failures, failing tests, missing evidence, truncation. */
  readonly unknowns: readonly string[]
  /** Paths already changed in this task run. */
  readonly currentChanges: readonly string[]
  /** Repository-relative paths the pending batch names; empty when none is known. */
  readonly allowedScope: readonly string[]
  /** Whether every pending call named at least one repository path. */
  readonly scopeKnown: boolean
  /** Verification entry and its coverage limits. */
  readonly acceptance: ExecutionAcceptance
  /** The batch of calls the host has not dispatched. */
  readonly batch: PendingBatch
  /** Remaining host budgets. */
  readonly resources: ExecutionResources
  /** Known executor identities, used only for anonymization and never serialized. */
  readonly identities: readonly string[]
}

/** Input facts one automatic routing trigger collects before it builds evidence. */
export interface ExecutionEvidenceInput {
  /** Session whose visible text, plan, and workspace root supply the evidence. */
  readonly session: Session
  /** Bounded structured facts the host already folded from this Session. */
  readonly signals: SessionSignals
  /** The pending, undispatched batch. */
  readonly batch: PendingBatch
  /** Byte budget for one pending call's argument excerpt. */
  readonly observationBytes: number
  /** Remaining cheap segments; null when uncapped. */
  readonly remainingSegments: number | null
  /** Remaining execution-label decisions. */
  readonly remainingDecisions: number
  /** Known executor identities to anonymize. */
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

/** Argument keys a tool uses to name the path it changes. */
const TOOL_PATH_KEYS = ['path', 'file_path', 'filePath'] as const

/** Paths a patch tool names inside its own patch text. */
const PATCH_PATH = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gmu

/** Most observations carried into one Decision input. */
const RECENT_OBSERVATIONS = 6

/** Most path prefixes one pending call may contribute. */
const MAX_PENDING_PATHS = 8

/** Optional state sections in the order the host drops them to fit the byte budget. */
const DROP_PRIORITY = [
  'requirements',
  'dependencies',
  'currentChanges',
  'observations',
  'resources',
  'allowedScope',
  'acceptance',
  'unknowns',
] as const

/** How much pending-argument detail survives one degradation level. */
type PendingDetail = 'full' | 'digest' | 'tool'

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
 * @param text - free text from the task, the parent's statement, or a tool fact.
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

/** Read the newest user-sourced statement that is not the task text itself. */
function latestUserRequirement(session: Session, task: string): string | undefined {
  for (const message of session.deriveMessages().reverse()) {
    if (message.role !== 'user' || message.source.kind !== 'user') continue
    const text = extractTextContent(message.content).trim()
    if (text === '' || text === task) continue
    return text
  }
  return undefined
}

/**
 * Read the repository-relative paths one pending call targets.
 * @param cwd - the Session workspace root that resolves an absolute path.
 * @param tool - registered tool name.
 * @param args - parsed call arguments.
 * @returns unique path prefixes, or an empty list when the call names no path.
 */
export function pendingPaths(cwd: string | undefined, tool: string, args: unknown): readonly string[] {
  const record = isRecord(args) ? args : undefined
  const paths: string[] = []
  if (record !== undefined) {
    for (const key of TOOL_PATH_KEYS) {
      const value = record[key]
      if (typeof value === 'string' && value.trim() !== '') paths.push(workspaceRelative(cwd, value.trim()))
    }
    if (paths.length === 0 && tool === 'apply_patch') {
      const patch = record['patch'] ?? record['input']
      if (typeof patch === 'string') {
        for (const match of patch.matchAll(PATCH_PATH)) {
          const named = match[1]
          if (named !== undefined && named.trim() !== '') paths.push(workspaceRelative(cwd, named.trim()))
        }
      }
    }
  }
  return [...new Set(paths)].slice(0, MAX_PENDING_PATHS)
}

/** Render one complete argument object as the single-line work description. */
function renderArguments(args: unknown): string {
  // Losslessly serializable by the tool-execution contract; JSON escapes every
  // control character inside a string, so the result is already one line.
  return args === undefined ? 'undefined' : JSON.stringify(args)
}

/**
 * Bound one pending call for the Decision and for the cheap package. The
 * excerpt always states its own truncation, and the digest covers the complete
 * arguments, so the two planes cannot be confused.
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
  return {
    callId: request.callId,
    tool: request.tool,
    paths: pendingPaths(cwd, request.tool, request.arguments),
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

/** Keep the newest observations whose serialized form fits the byte budget. */
function boundedObservations(
  observations: readonly ExecutionObservation[],
  maxBytes: number,
): readonly ExecutionObservation[] {
  if (maxBytes < 2) return []
  const kept: ExecutionObservation[] = []
  for (const observation of observations.slice(-RECENT_OBSERVATIONS).reverse()) {
    const next = [observation, ...kept]
    if (utf8Length(JSON.stringify(next)) > maxBytes) break
    kept.unshift(observation)
  }
  return kept
}

/**
 * Collect one work segment from facts the host already observed: the parent's
 * goal statement or in-progress plan item, its latest reasoning, user
 * requirements beyond the task, recent tool outcomes with their sources, the
 * paths already read or changed, the bounded pending batch, and the acceptance
 * entry when the parent declared one. A fact the host cannot observe becomes an
 * entry in `unknowns`; it never prevents the judgment.
 * @param input - Session, tracked facts, pending batch, and remaining budgets.
 * @returns the evidence, including every observed gap.
 */
export function collectExecutionEvidence(input: ExecutionEvidenceInput): ExecutionEvidence {
  const { session, signals, batch } = input
  const planItem = signals.plan.find(item => item.status === 'in_progress')
  const stated = signals.lastAssistant.trim()
  const reasoning = signals.lastReasoning.trim()
  const objective = planItem !== undefined
    ? planItem.content.trim()
    : stated !== '' ? stated : reasoning !== '' ? reasoning : null
  const objectiveSource: ExecutionEvidence['objectiveSource'] = objective === null
    ? 'none'
    : planItem !== undefined
      ? 'todo_plan'
      : stated !== '' ? 'assistant_statement' : 'assistant_reasoning'
  const task = currentTask(session, [])
  const requirement = latestUserRequirement(session, task)
  const outcomes = signals.batches.flatMap(entry => entry.outcomes).slice(-RECENT_OBSERVATIONS)
  const observations = boundedObservations(outcomes.map(outcome => ({
    source: [outcome.tool, outcome.path ?? '', outcome.commandClass ?? ''].filter(part => part !== '').join(' '),
    fact: [
      outcome.ok ? 'ok' : `error ${outcome.errorCode ?? 'unknown'}`,
      outcome.tests === undefined ? '' : `${String(outcome.tests.passed)} passed ${String(outcome.tests.failed)} failed`,
    ].filter(part => part !== '').join('; '),
  })), input.observationBytes)
  const dependencies = [...new Set(outcomes.flatMap(outcome => outcome.ok
    && outcome.path !== undefined
    && outcome.tool === 'read' ? [outcome.path] : []))].slice(-RECENT_OBSERVATIONS)
  // A failed write leaves no modification behind, so only successful calls count
  // as current changes; the conservative report the loop state carries keeps
  // every attributed path.
  const written = [...new Set(signals.batches
    .flatMap(entry => entry.outcomes)
    .flatMap(outcome => outcome.ok && outcome.path !== undefined && isMutatingTool(outcome.tool)
      ? [outcome.path]
      : []))].slice(-8)
  const declared = parseDeclaredAcceptance(signals.lastAssistant)
  const allowedScope = [...new Set(batch.calls.flatMap(call => call.paths))]
  const unknowns: string[] = []
  if (planItem === undefined) unknowns.push('no in-progress plan item was declared')
  if (stated === '') unknowns.push('the current turn states no visible goal text')
  if (reasoning === '') unknowns.push('the current turn states no reasoning text')
  if (objective === null) {
    unknowns.push('no local objective could be read from the plan, the visible text, or the reasoning')
  }
  if (!batch.complete) unknowns.push('the pending calls are not all visible in the assistant message that produced them')
  for (const call of batch.calls) {
    if (call.paths.length === 0) unknowns.push(`the pending ${call.tool} call names no repository path`)
    if (call.truncated) {
      unknowns.push(`the arguments of the pending ${call.tool} call are excerpted: ${String(utf8Length(call.summary))}`
        + ` of ${String(call.argumentsBytes)} bytes shown`)
    }
  }
  if (signals.repeatedErrors > 0 && signals.lastError !== undefined) {
    unknowns.push(`repeated ${signals.lastError.tool} error ${signals.lastError.code}`
      + ` (${String(signals.repeatedErrors)} times)`)
  }
  const failingTests = signals.lastTestOutcome?.tests
  if (failingTests !== undefined && failingTests.failed > 0) {
    unknowns.push(`failing tests reported: ${String(failingTests.failed)}`)
  }
  if (declared === undefined) unknowns.push('no public check command was declared for this work')
  return {
    task,
    objective,
    objectiveSource,
    requirements: requirement === undefined ? [] : [requirement],
    observations,
    dependencies,
    unknowns,
    currentChanges: written,
    allowedScope,
    scopeKnown: batch.calls.every(call => call.paths.length > 0),
    acceptance: declared === undefined
      ? {
        command: null,
        source: 'none',
        coverage: 'No command was declared, so the host can verify only that changes stay inside the allowed paths '
          + 'and that every tool call settled; it cannot verify the behavior.',
      }
      : {
        command: declared,
        source: 'parent_declaration',
        coverage: 'One command line run from the repository root; a pass covers only what that command checks.',
      },
    batch,
    resources: { remainingSegments: input.remainingSegments, remainingDecisions: input.remainingDecisions },
    identities: input.identities,
  }
}

/** Read the acceptance command from a work-intent line the parent itself stated. */
function parseDeclaredAcceptance(assistant: string): string | undefined {
  const line = assistant.split(/\r?\n/).find(value => /^\s*(?:work intent|工作意图)\s*[:：]/iu.test(value))
  if (line === undefined) return undefined
  const match = /(?:^|[;；])\s*(?:acceptance|验收)\s*[:：]?\s*([^;；]+?)\s*$/iu.exec(line)
  const command = (match?.[1] ?? '').replace(/[。．]+$/u, '').trim()
  return command === '' || /^(?:unknown|未知)$/iu.test(command) ? undefined : command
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

/** Render the pending batch at one detail level. */
function pendingBatchState(batch: PendingBatch, detail: PendingDetail): Record<string, unknown> {
  return {
    complete: batch.complete,
    calls: batch.calls.map((call) => {
      const head = { tool: call.tool, paths: call.paths }
      if (detail === 'tool') return head
      const argumentsState = detail === 'full'
        ? { excerpt: call.summary, truncated: call.truncated }
        : { excerpt: null, truncated: true }
      return {
        ...head,
        arguments: {
          ...argumentsState,
          bytes: call.argumentsBytes,
          digest: call.argumentsDigest,
        },
      }
    }),
  }
}

/**
 * Build one candidate fixed state. `task` is added by the byte-fitting step so
 * it can absorb whatever budget remains.
 */
function fixedState(
  evidence: ExecutionEvidence,
  dropped: ReadonlySet<string>,
  detail: PendingDetail,
): Record<string, unknown> {
  const kept: Record<string, unknown> = {
    stage: 'execution',
    objective: evidence.objective,
    objectiveSource: evidence.objectiveSource,
    pendingWork: pendingBatchState(evidence.batch, detail),
  }
  if (!dropped.has('unknowns')) kept['unknowns'] = evidence.unknowns
  if (!dropped.has('acceptance')) kept['acceptance'] = evidence.acceptance
  if (!dropped.has('allowedScope')) {
    kept['allowedScope'] = evidence.allowedScope
    kept['scopeKnown'] = evidence.scopeKnown
  }
  if (!dropped.has('observations')) kept['observations'] = evidence.observations
  if (!dropped.has('dependencies')) kept['dependencies'] = evidence.dependencies
  if (!dropped.has('currentChanges')) kept['currentChanges'] = evidence.currentChanges
  if (!dropped.has('requirements')) kept['requirements'] = evidence.requirements
  if (!dropped.has('resources')) kept['resources'] = evidence.resources
  return kept
}

/** Add the task's own truncation record without losing an existing omission list. */
function withTaskTruncation(bounded: Record<string, unknown>, task: string): Record<string, unknown> {
  const existing = bounded['truncation']
  const truncation = isRecord(existing) ? existing : {}
  return {
    ...bounded,
    truncation: {
      ...truncation,
      task: { shownBytes: utf8Length(String(bounded['task'])), totalBytes: utf8Length(task) },
    },
  }
}

/**
 * Fit one candidate by shortening only its task text. A candidate whose fixed
 * fields alone exceed the budget returns undefined and lets the caller drop more.
 */
function fitCandidate(
  fixed: Record<string, unknown>,
  task: string,
  maxBytes: number,
): Record<string, unknown> | undefined {
  let record = fixed
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const bounded = boundedState(record, task, maxBytes)
    if (bounded === undefined) return undefined
    const next = bounded['task'] === task ? bounded : withTaskTruncation(bounded, task)
    if (utf8Length(JSON.stringify(next)) <= maxBytes) return next
    record = next
  }
  return undefined
}

/**
 * Build the bounded native state for one execution-label decision. Missing facts
 * are serialized as null or as an explicit unknown. A budget that cannot hold the
 * optional sections drops them and records what it dropped, so a minimal legal
 * request always exists instead of a cancelled judgment. Every string value is
 * anonymized, and a value that still names a known identity is redacted in place
 * rather than dropping the request.
 * @param evidence - collected work segment.
 * @param maxBytes - complete serialized state budget.
 * @returns the native state and whether a redaction was needed.
 */
export function executionState(evidence: ExecutionEvidence, maxBytes: number): ExecutionState {
  const identities = evidence.identities
  const candidates: Record<string, unknown>[] = []
  for (const detail of ['full', 'digest', 'tool'] as const) {
    for (let count = 0; count <= DROP_PRIORITY.length; count += 1) {
      const omitted = DROP_PRIORITY.slice(0, count)
      const fixed = fixedState(evidence, new Set(omitted), detail)
      candidates.push(omitted.length === 0 ? fixed : { ...fixed, truncation: { omitted } })
    }
  }
  // The last two candidates keep the request legal when even the mandatory
  // sections cannot carry the task and the pending arguments.
  const named = { complete: evidence.batch.complete, calls: evidence.batch.calls.map(call => ({ tool: call.tool })) }
  candidates.push({
    stage: 'execution',
    objective: evidence.objective,
    objectiveSource: evidence.objectiveSource,
    pendingWork: named,
    truncation: { omitted: ['facts'] },
  })
  candidates.push({
    stage: 'execution',
    pendingWork: named,
    truncation: { omitted: ['objective', 'facts'] },
  })
  for (const candidate of candidates) {
    const fitted = fitCandidate(candidate, evidence.task, maxBytes)
    if (fitted !== undefined) return sanitizeState(fitted, identities)
  }
  // A budget below the smallest legal request cannot be honored; the smallest
  // honest request is still submitted instead of cancelling the judgment.
  return sanitizeState(candidates[candidates.length - 1] ?? { stage: 'execution' }, identities)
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

/**
 * Build the two-label question. The instruction is symmetric: it asks which
 * executor is expected to hold quality at lower total cost under the supplied
 * evidence, names the costs to weigh, states that no measurement exists, and
 * says that an absent or unknown field is a fact for the Decision to weigh.
 * Configured label text passes the same identity replacement as the state.
 * @param labels - configured natural-language label descriptions.
 * @param identities - known executor identities to anonymize.
 * @returns the native questions submitted for one execution-label decision.
 */
export function executionQuestions(
  labels: ExecutionLabels,
  identities: readonly string[] = [],
): Record<string, NativeChoiceQuestion> {
  const instructions = 'Which executor should carry out the pending work described in pendingWork? '
    + 'Choose the executor expected to hold the quality of the result at the lower total cost in the current '
    + 'work and evidence. Weigh the complexity of the work and its unknown dependencies, the context the cheap '
    + 'executor would need, the handoff and verification overhead, and the review, repair, or redo a failed '
    + 'attempt would require. A field that is null or marked unknown is a fact the host could not observe; '
    + 'weigh whether the remaining facts are enough to carry out the pending work. Neither executor has been '
    + 'measured here; assume no price, latency, or success rate. Answer with one label.'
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

/**
 * Build the cheap executor's work package from the same evidence the Decision
 * saw, without anonymization. The package states the pending operations the
 * parent did not run, the observed facts, the allowed paths, the acceptance
 * entry when one exists, and when the executor must stop. A truncated argument
 * excerpt is named as such and never presented as the complete operation. A
 * batch that names no path keeps the whole repository in scope instead of
 * shrinking the work to an invented one.
 * @param evidence - collected work segment.
 * @returns the package and the scope prefixes used to settle its changes.
 */
export function executionPackage(evidence: ExecutionEvidence): ExecutionPackage {
  const calls = evidence.batch.calls
  const tools = [...new Set(calls.map(call => call.tool))]
  const scope = [...new Set(calls.flatMap(call => call.paths))]
  const named = tools.join(', ')
  const plural = tools.length === 1 ? '' : 's'
  const facts = [
    ...evidence.observations.map(observation => `${observation.source}: ${observation.fact}`),
    ...evidence.dependencies.map(path => `already read: ${path}`),
    ...evidence.unknowns.map(unknown => `unknown: ${unknown}`),
  ].join('; ')
  return {
    request: {
      goal: evidence.objective === null
        ? `Carry out the pending ${named} operation${plural} the parent did not run (not executed yet).`
        : `${evidence.objective} (pending ${named} operation${plural} on `
          + `${scope.length === 0 ? 'paths the parent did not name' : scope.join(', ')}, not executed yet)`,
      scope: scope.length === 0
        ? 'unknown; the parent named no path, so the whole repository is in scope'
        : scope.join(', '),
      facts: facts === '' ? 'No prior tool evidence is available; inspect the allowed paths first.' : facts,
      direction: calls.map(call => `- ${describeCall(call)}`).join('\n')
        + '\nComplete the pending calls the parent did not run, keep the repository\'s existing conventions, '
        + 'and change only the allowed paths.',
      acceptance: evidence.acceptance.command ?? '',
      stopIf: 'Stop if the target no longer matches the described state, if completing the work needs paths outside '
        + 'the allowed paths, or if it cannot be done without the parent conversation.',
    },
    scopePrefixes: scope.length === 0 ? [REPOSITORY_SCOPE] : scope,
  }
}

/**
 * Compute the evidence digest used to correlate one judgment in the audit. A
 * new execution boundary always opens a new judgment; the digest never filters
 * one, because identical evidence at a later step is still a new decision.
 * @param evidence - collected work segment.
 * @returns a stable hex digest.
 */
export function executionEvidenceDigest(evidence: ExecutionEvidence): string {
  const canonical = {
    objective: evidence.objective,
    objectiveSource: evidence.objectiveSource,
    requirements: evidence.requirements,
    calls: evidence.batch.calls.map(call => ({
      tool: call.tool,
      paths: call.paths,
      argumentsDigest: call.argumentsDigest,
    })),
    allowedScope: evidence.allowedScope,
    dependencies: [...evidence.dependencies].sort(),
    currentChanges: [...evidence.currentChanges].sort(),
    acceptance: evidence.acceptance.command,
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}
