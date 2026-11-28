/**
 * Anonymized Decision input for host-triggered execution-label routing.
 *
 * The Decision chooses only between the `strong` and `cheap` execution labels.
 * This module collects the pending work and the evidence the host already
 * observed, renders the native state with every known executor identity
 * replaced by one placeholder, builds the two-label question, and maps the
 * native answer back to a label. It never receives a provider, model, effort,
 * credential, endpoint, host configuration object, or raw routing log.
 *
 * @module @deepseek-ai/dsh-decision-routing/execution
 */

import { createHash } from 'node:crypto'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import { boundedState, readChoiceAnswer, type NativeChoiceQuestion, type NativeDecisionResult } from './alibaba.ts'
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

/** One pending tool call the host has not dispatched yet. */
export interface PendingWork {
  /** Tool the parent asked to run. */
  readonly tool: string
  /** Repository-relative paths the call targets; never empty when routing is offered. */
  readonly paths: readonly string[]
  /** Complete losslessly rendered arguments, bounded by the configured summary budget. */
  readonly summary: string
  /** SHA256 of the complete arguments; used for evidence deduplication only. */
  readonly argumentsDigest: string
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
  /** Command line the host can run, or undefined when the parent declared none. */
  readonly command: string | undefined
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
  /** Current behavior goal, taken from the parent's own visible text or plan. */
  readonly objective: string
  /** Which parent-visible source stated the objective. */
  readonly objectiveSource: 'todo_plan' | 'assistant_statement' | 'assistant_reasoning'
  /** Relevant user requirements beyond the task text itself. */
  readonly requirements: readonly string[]
  /** Observed code facts with their sources, newest last. */
  readonly observations: readonly ExecutionObservation[]
  /** Inputs the parent already read for this work. */
  readonly dependencies: readonly string[]
  /** Known unknowns: repeated failures, failing tests, or a missing check. */
  readonly unknowns: readonly string[]
  /** Paths already changed in this task run. */
  readonly currentChanges: readonly string[]
  /** Repository-relative path prefixes the pending work may touch. */
  readonly allowedScope: readonly string[]
  /** Verification entry and its coverage limits. */
  readonly acceptance: ExecutionAcceptance
  /** The tool call the host has not dispatched. */
  readonly pending: PendingWork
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
  /** The pending, undispatched tool call. */
  readonly pending: PendingWork
  /** Byte budget for the observation summary. */
  readonly observationBytes: number
  /** Remaining cheap segments; null when uncapped. */
  readonly remainingSegments: number | null
  /** Remaining execution-label decisions. */
  readonly remainingDecisions: number
  /** Known executor identities to anonymize. */
  readonly identities: readonly string[]
}

/** Whether the host could form a work segment from the evidence it has. */
export type ExecutionEvidenceResult =
  | { readonly kind: 'ready'; readonly evidence: ExecutionEvidence }
  | { readonly kind: 'insufficient'; readonly reason: ExecutionEvidenceFault }

/** Why the host kept the parent without submitting a Decision. */
export type ExecutionEvidenceFault = 'no_objective' | 'pending_work_too_large'

/** Whether the native state could be built safely. */
export type ExecutionStateResult =
  | { readonly kind: 'ready'; readonly state: Record<string, unknown> }
  | { readonly kind: 'unavailable'; readonly reason: 'state_too_large' | 'identity_leak' }

/** Why a native execution answer cannot be mapped to a label. */
export type ExecutionAnswerFault = 'missing_answer' | 'wrong_type' | 'unknown_label'

/** Effective label read from one native answer. */
export type ExecutionChoice =
  | { readonly kind: 'label'; readonly label: ExecutionLabel }
  | { readonly kind: 'fault'; readonly reason: ExecutionAnswerFault }

/** Whether a candidate call could form a scoped work segment, and the segment when it can. */
export type PendingWorkResult =
  | { readonly kind: 'ready'; readonly pending: PendingWork }
  /** The call names no repository path, so the host cannot tell a scoped change from another. */
  | { readonly kind: 'unscoped' }
  /** The complete arguments do not fit the configured summary budget. */
  | { readonly kind: 'too_large' }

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

/** Most path prefixes a pending call may contribute. */
const MAX_PENDING_PATHS = 8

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
  return JSON.stringify(args)
}

/**
 * Build the pending-work evidence for one undispatched call.
 * @param cwd - the Session workspace root that resolves an absolute path.
 * @param tool - registered tool name.
 * @param args - parsed call arguments.
 * @param maxBytes - byte budget for the rendered arguments.
 * @returns the pending work, or why the host cannot form a scoped segment from it.
 */
export function pendingWork(
  cwd: string | undefined,
  tool: string,
  args: unknown,
  maxBytes: number,
): PendingWorkResult {
  const paths = pendingPaths(cwd, tool, args)
  if (paths.length === 0) return { kind: 'unscoped' }
  const summary = renderArguments(args)
  if (utf8Length(summary) > maxBytes) return { kind: 'too_large' }
  return {
    kind: 'ready',
    pending: {
      tool,
      paths,
      summary,
      argumentsDigest: createHash('sha256').update(summary).digest('hex'),
    },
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
 * own goal statement, its in-progress plan item, or — when it writes no visible
 * prose — its latest reasoning, plus user requirements beyond the task, recent
 * tool outcomes with their sources, the paths already read or changed, the
 * pending call's scope, and the acceptance entry when the parent declared one.
 * @param input - Session, tracked facts, pending call, and remaining budgets.
 * @returns the evidence, or the reason no work segment could be formed.
 */
export function collectExecutionEvidence(input: ExecutionEvidenceInput): ExecutionEvidenceResult {
  const { session, signals, pending } = input
  const planItem = signals.plan.find(item => item.status === 'in_progress')
  const stated = signals.lastAssistant.trim()
  // A reasoning-only turn states the goal in the parent's own words; a parent that
  // writes no visible prose still says what it is doing, and without this the
  // trigger would never fire for such a model.
  const objective = planItem !== undefined
    ? planItem.content.trim()
    : stated !== '' ? stated : signals.lastReasoning.trim()
  if (objective === '') return { kind: 'insufficient', reason: 'no_objective' }
  const objectiveSource: ExecutionEvidence['objectiveSource'] = planItem !== undefined
    ? 'todo_plan'
    : stated !== '' ? 'assistant_statement' : 'assistant_reasoning'
  const task = currentTask(session, [])
  const requirement = latestUserRequirement(session, task)
  const outcomes = signals.batches.flatMap(batch => batch.outcomes).slice(-RECENT_OBSERVATIONS)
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
    .flatMap(batch => batch.outcomes)
    .flatMap(outcome => outcome.ok && outcome.path !== undefined && isMutatingTool(outcome.tool)
      ? [outcome.path]
      : []))].slice(-8)
  const declared = parseDeclaredAcceptance(signals.lastAssistant)
  const unknowns: string[] = []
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
    kind: 'ready',
    evidence: {
      task,
      objective,
      objectiveSource,
      requirements: requirement === undefined ? [] : [requirement],
      observations,
      dependencies,
      unknowns,
      currentChanges: written,
      allowedScope: pending.paths,
      acceptance: declared === undefined
        ? {
          command: undefined,
          source: 'none',
          coverage: 'No command was declared, so the host can verify only that changes stay inside the allowed paths '
            + 'and that every tool call settled; it cannot verify the behavior.',
        }
        : {
          command: declared,
          source: 'parent_declaration',
          coverage: 'One command line run from the repository root; a pass covers only what that command checks.',
        },
      pending,
      resources: { remainingSegments: input.remainingSegments, remainingDecisions: input.remainingDecisions },
      identities: input.identities,
    },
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

/**
 * Build the bounded native state for one execution-label decision. Every string
 * value is anonymized, and the result is rejected when a known identity
 * survives, so a free-text occurrence cannot reach the Decision.
 * @param evidence - collected work segment.
 * @param maxBytes - complete serialized state budget.
 * @returns the native state, or the reason it could not be built.
 */
export function executionState(evidence: ExecutionEvidence, maxBytes: number): ExecutionStateResult {
  const identities = evidence.identities
  const fixed: Record<string, unknown> = {
    stage: 'execution',
    objective: anonymizeIdentity(evidence.objective, identities),
    objectiveSource: evidence.objectiveSource,
    requirements: evidence.requirements.map(requirement => anonymizeIdentity(requirement, identities)),
    observations: evidence.observations.map(observation => ({
      source: anonymizeIdentity(observation.source, identities),
      fact: anonymizeIdentity(observation.fact, identities),
    })),
    dependencies: evidence.dependencies.map(path => anonymizeIdentity(path, identities)),
    unknowns: evidence.unknowns.map(unknown => anonymizeIdentity(unknown, identities)),
    currentChanges: evidence.currentChanges.map(path => anonymizeIdentity(path, identities)),
    allowedScope: evidence.allowedScope.map(path => anonymizeIdentity(path, identities)),
    acceptance: {
      command: evidence.acceptance.command === undefined
        ? null
        : anonymizeIdentity(evidence.acceptance.command, identities),
      source: evidence.acceptance.source,
      coverage: anonymizeIdentity(evidence.acceptance.coverage, identities),
    },
    pendingWork: {
      tool: evidence.pending.tool,
      paths: evidence.pending.paths.map(path => anonymizeIdentity(path, identities)),
      summary: anonymizeIdentity(evidence.pending.summary, identities),
    },
    resources: evidence.resources,
  }
  const state = boundedState(fixed, anonymizeIdentity(evidence.task, identities), maxBytes)
  if (state === undefined) return { kind: 'unavailable', reason: 'state_too_large' }
  if (leaksIdentity(JSON.stringify(state), identities)) {
    return { kind: 'unavailable', reason: 'identity_leak' }
  }
  return { kind: 'ready', state }
}

/**
 * Build the two-label question. The instruction is symmetric: it asks which
 * executor is expected to hold quality at lower total cost under the supplied
 * evidence, names the costs to weigh, and states that no measurement exists.
 * @param labels - configured natural-language label descriptions.
 * @returns the native questions submitted for one execution-label decision.
 */
export function executionQuestions(labels: ExecutionLabels): Record<string, NativeChoiceQuestion> {
  return {
    [EXECUTION_QUESTION]: {
      type: 'choice',
      instructions: 'Which executor should carry out the pending work described in pendingWork? '
        + 'Choose the executor expected to hold the quality of the result at the lower total cost in the current '
        + 'work and evidence. Weigh the complexity of the work and its unknown dependencies, the context the cheap '
        + 'executor would need, the handoff and verification overhead, and the review, repair, or redo a failed '
        + 'attempt would require. Neither executor has been measured here; assume no price, latency, or success '
        + 'rate. Answer with one label.',
      criteria: { [STRONG_LABEL]: labels.strong, [CHEAP_LABEL]: labels.cheap },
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

/**
 * Build the cheap executor's work package from the same evidence the Decision
 * saw, without anonymization. The package states the pending operation the
 * parent did not run, the observed facts, the allowed paths, the acceptance
 * entry when one exists, and when the executor must stop.
 * @param evidence - collected work segment.
 * @returns the package and the scope prefixes used to settle its changes.
 */
export function executionPackage(evidence: ExecutionEvidence): ExecutionPackage {
  const facts = [
    ...evidence.observations.map(observation => `${observation.source}: ${observation.fact}`),
    ...evidence.dependencies.map(path => `already read: ${path}`),
    ...evidence.unknowns.map(unknown => `unknown: ${unknown}`),
  ].join('; ')
  return {
    request: {
      goal: `${evidence.objective} (pending ${evidence.pending.tool} operation on `
        + `${evidence.pending.paths.join(', ')}, not executed yet)`,
      scope: evidence.pending.paths.join(', '),
      facts: facts === '' ? 'No prior tool evidence is available; inspect the allowed paths first.' : facts,
      direction: `Complete the pending ${evidence.pending.tool} call the parent did not run: `
        + `${evidence.pending.summary}. Keep the repository's existing conventions and change only the allowed paths.`,
      acceptance: evidence.acceptance.command ?? '',
      stopIf: 'Stop if the target no longer matches the described state, if completing the work needs paths outside '
        + 'the allowed paths, or if it cannot be done without the parent conversation.',
    },
    scopePrefixes: evidence.pending.paths,
  }
}

/**
 * Compute the evidence digest used to suppress a repeated judgment. It covers
 * the goal, the user requirements, the pending operation, the scope, the paths
 * the parent already read, the changed paths, and the acceptance entry. Outcome
 * details are excluded, so repeating the same operation after it failed to
 * change anything is the same evidence, while a new dependency, a new
 * modification, a new goal, or a new pending operation opens a new judgment.
 * @param evidence - collected work segment.
 * @returns a stable hex digest.
 */
export function executionEvidenceDigest(evidence: ExecutionEvidence): string {
  const canonical = {
    objective: evidence.objective,
    objectiveSource: evidence.objectiveSource,
    requirements: evidence.requirements,
    tool: evidence.pending.tool,
    paths: evidence.pending.paths,
    argumentsDigest: evidence.pending.argumentsDigest,
    allowedScope: evidence.allowedScope,
    dependencies: [...evidence.dependencies].sort(),
    currentChanges: [...evidence.currentChanges].sort(),
    acceptance: evidence.acceptance.command ?? null,
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}
