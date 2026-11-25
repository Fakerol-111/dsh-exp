/**
 * First-prompt Decision routing for Web Session submissions.
 *
 * A fresh conversation resolves its first task's selection before the prompt
 * enters the inbox. The routing service is an optional experimental peer read
 * through a structural port, so a deployment without it keeps the plain
 * submission path. Acceptance timing starts before the Decision and is recorded
 * through the optional token meter.
 *
 * @module @deepseek-ai/dsh-session-controller/first-prompt
 */

import { performance } from 'node:perf_hooks'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { DecisionDiagnostic, DecisionTelemetryRecord, TaskRunTiming } from '@deepseek-ai/dsh-token-meter'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/** Task facts one first-prompt Decision observes. */
export interface FirstTaskDecisionInput {
  /** Task run the Decision diagnostics belong to; a fresh conversation starts at `turn:1`. */
  readonly taskRunId: string
  /** Browser request identity, used only for diagnostics. */
  readonly requestId: string
  /** Accepted prompt text, bounded again by the routing service. */
  readonly task: string
  /** Selection the task would use without routing. */
  readonly baseline: Readonly<ModelSelection>
  /** Host wall-clock acceptance time captured before this call. */
  readonly acceptedAt: number
  /** Submission cancellation; aborting discards the Decision instead of falling back. */
  readonly signal: AbortSignal
}

/** Effective routing outcome consumed through the structural port. */
export interface FirstTaskDecisionOutcome {
  readonly selection: Readonly<ModelSelection>
  readonly status: 'disabled' | 'applied' | 'shadow' | 'fallback'
  readonly decisionId?: string
  readonly telemetry?: DecisionTelemetryRecord
}

/**
 * Optional task-start routing seam. The experimental plugin owns this service;
 * this release package reads it only when mounted and never depends on it.
 */
export interface FirstTaskRoutingPort {
  resolveTaskStart(input: FirstTaskDecisionInput): Promise<FirstTaskDecisionOutcome>
  bindTaskStart(agent: Agent, outcome: FirstTaskDecisionOutcome): void
}

/** Effective first-task routing facts the submission path continues with. */
export interface FirstTaskRoutingResult {
  /** Complete selection the first step must use. */
  readonly selection: Readonly<ModelSelection>
  /** Selection captured before routing. */
  readonly baseline: Readonly<ModelSelection>
  /** Whether a manual user choice replaced the Decision result. */
  readonly manual: boolean
  /** Monotonic milliseconds the Decision blocked this submission, including a reselect recheck. */
  readonly blockingMs: number
  /** Decision facts to persist when the submission fails after routing but before its message is durable. */
  readonly decision: {
    readonly status: FirstTaskDecisionOutcome['status']
    readonly decisionId?: string
    readonly telemetry?: DecisionTelemetryRecord
  }
}

/** Read the optional routing service through the global service store.
 * @param ctx - Host context whose service store may carry `decisionRouting`.
 * @returns the structural routing port, or undefined when no service is mounted.
 */
export function firstTaskRoutingPort(ctx: Context): FirstTaskRoutingPort | undefined {
  const value: unknown = ctx.get('decisionRouting')
  if (value === null || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const resolve = record['resolveTaskStart']
  const bind = record['bindTaskStart']
  if (typeof resolve !== 'function' || typeof bind !== 'function') return undefined
  return {
    resolveTaskStart: async (input: FirstTaskDecisionInput): Promise<FirstTaskDecisionOutcome> =>
      await resolve.call(value, input) as FirstTaskDecisionOutcome,
    bindTaskStart: (agent: Agent, outcome: FirstTaskDecisionOutcome): void => {
      bind.call(value, agent, outcome)
    },
  }
}

/** Compare provider, model, and explicit effort. */
function sameSelection(left: Readonly<ModelSelection>, right: Readonly<ModelSelection>): boolean {
  return left.provider === right.provider
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
}

/**
 * Settle one adapter lookup, rejecting with the submission's reason when it
 * aborts first.
 *
 * A wait that aborts still absorbs its own settlement, so an adapter that
 * ignores the signal cannot stall the submission or surface an unhandled
 * rejection from a late answer or failure.
 * @param work - the adapter-owned wait.
 * @param signal - submission cancellation.
 * @returns the settled value when the wait wins.
 * @throws the submission's reason when it aborts first, or the adapter's own rejection.
 */
function settleUnlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.then(() => undefined, () => undefined)
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the caller-owned AbortSignal reason.
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      void work.then(() => undefined, () => undefined)
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the caller-owned AbortSignal reason.
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Adapter rejections may carry non-Error values.
        reject(error)
      },
    )
  })
}

/**
 * Whether the effective selection could receive the prompt's live images.
 *
 * The answer belongs to the selection read before the call. The submission's
 * cancellation ends the wait even when the adapter ignores it; a late answer or
 * failure is absorbed and never changes this outcome or a later submission.
 * @param ctx - Host context carrying the LLM service.
 * @param selection - effective route the answer is about.
 * @param signal - submission cancellation.
 * @returns whether images are allowed; an aborted or unverifiable lookup reports false.
 */
async function supportsImages(
  ctx: Context,
  selection: Readonly<ModelSelection>,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false
  try {
    const info = await settleUnlessAborted(
      ctx.llm.resolveModelInfo(selection.provider, selection.model, signal),
      signal,
    )
    return info.inputModalities === undefined || info.inputModalities.includes('image')
  } catch (_error: unknown) {
    // An unverifiable target must not receive input the baseline was checked for.
    return false
  }
}

/** Replace a Decision record with the outcome that actually happens. */
function rejectedTelemetry(
  record: DecisionTelemetryRecord,
  rejectionCode: string,
): DecisionTelemetryRecord {
  return {
    ...record,
    outcome: 'unavailable',
    rejectionCode,
    diagnostics: [EFFECT_DIAGNOSTIC, ROUTE_DIAGNOSTIC].map(diagnostic => ({
      ...diagnostic,
      status: 'unavailable' as const,
      reason: rejectionCode,
    })),
  }
}

/**
 * Mark a Decision record as cancelled by its submission.
 *
 * The record keeps its identity, provider/model, known usage, usage status,
 * blocking, and end time; only the result and diagnostics change, so a
 * cancelled call never reads as an applied suggestion or a stale rejection.
 * @param record - the Decision settled by the submission.
 * @returns the same record marked `unavailable` with rejection code `cancelled`.
 */
function cancelledTelemetry(record: DecisionTelemetryRecord): DecisionTelemetryRecord {
  return rejectedTelemetry(record, 'cancelled')
}

/** Move a Decision record to a submission run that settles without a turn. */
function rekeyDecision(
  record: DecisionTelemetryRecord | undefined,
  taskRunId: string,
): DecisionTelemetryRecord | undefined {
  return record === undefined ? undefined : { ...record, taskRunId }
}

/** Settle a Decision record's blocking and end time at the point routing continues. */
function settledTelemetry(
  record: DecisionTelemetryRecord,
  timing: { readonly blockingMs: number; readonly endedAt: number },
): DecisionTelemetryRecord {
  return { ...record, blockingMs: timing.blockingMs, endedAt: timing.endedAt }
}

const EFFECT_DIAGNOSTIC: DecisionDiagnostic = { check: 'effort', status: 'unavailable' }
const ROUTE_DIAGNOSTIC: DecisionDiagnostic = { check: 'route', status: 'unavailable' }

/** Record one Decision settlement through the optional token meter. */
function recordDecision(ctx: Context, session: Session, record: DecisionTelemetryRecord | undefined): void {
  if (record === undefined) return
  ctx.get('tokenMeter')?.recordDecisionTelemetry(session, record)
}

/**
 * Resolve the first task's effective selection before its prompt is queued.
 *
 * A manual selection recorded before the submission locks the route, so no
 * Decision is made. While a Decision waits, any recorded reselection wins over
 * its late answer; the image capability check re-reads that selection after its
 * own await, so a reselection made during the check is handled before commit.
 * A manual reselection also fails the prompt when its model cannot receive the
 * submitted images. An applied route must accept the prompt's live images or
 * the baseline stays in effect. Cancellation ends the wait immediately, even
 * while a capability query is still pending, and releases the submission's
 * admission order; a late answer or failure changes nothing. The reported
 * blocking spans the complete routing wait and is settled into the same
 * Decision record on every outcome and cancellation path. A cancelled
 * submission's Decision becomes `unavailable` with rejection code `cancelled`,
 * keeping its identity, known usage, and measured blocking on that submission.
 *
 * @param ctx - Host context carrying the optional routing service.
 * @param agent - live Agent that will run the first turn.
 * @param facts - accepted task text, request identity, acceptance time, and cancellation.
 * @param hasImage - whether the prompt carries a live image occurrence.
 * @returns the selection to use plus its Decision facts, or undefined when the Agent has no baseline route.
 * @throws the submission's abort reason when it is cancelled during the Decision.
 * @throws RemoteError `session/not-found` when the Agent is disposed during the Decision.
 * @throws RemoteError `session/attachment-invalid` when a manual choice cannot receive the images.
 */
export async function routeFirstTask(
  ctx: Context,
  agent: Agent,
  facts: {
    readonly requestId: string
    readonly task: string
    readonly acceptedAt: number
    /** Submission-scoped run identity used when the Decision settles without a turn. */
    readonly attemptId: string
    readonly signal: AbortSignal
  },
  hasImage: boolean,
): Promise<FirstTaskRoutingResult | undefined> {
  const session = agent.session
  const baseline = agent.model.current()
  const routing = firstTaskRoutingPort(ctx)
  // A user's explicit choice is a lock: routing observes nothing and changes
  // nothing, and the intake already validated the images for that route.
  if (baseline === undefined) return undefined
  if (routing === undefined || agent.model.selectionSource() === 'manual') {
    return {
      selection: baseline,
      baseline,
      manual: agent.model.selectionSource() === 'manual',
      blockingMs: 0,
      decision: { status: 'disabled' },
    }
  }

  const decisionStartedAt = performance.now()
  // Blocking is measured from one monotonic origin until routing can continue,
  // so it covers the Decision request, candidate handling, and every image
  // capability or reselection recheck wait. Ordinary work after this point is
  // never part of it.
  const routeTiming = (): { readonly blockingMs: number; readonly endedAt: number } => ({
    blockingMs: Math.max(0, Math.round(performance.now() - decisionStartedAt)),
    endedAt: Date.now(),
  })
  const outcome = await routing.resolveTaskStart({
    taskRunId: 'turn:1',
    requestId: facts.requestId,
    task: facts.task,
    baseline,
    acceptedAt: facts.acceptedAt,
    signal: facts.signal,
  })
  // A result that arrives after cancellation must not enqueue or rewrite a
  // selection; its known usage still belongs to the settled submission.
  if (facts.signal.aborted) {
    recordDecision(ctx, session, rekeyDecision(
      outcome.telemetry === undefined
        ? undefined
        : settledTelemetry(cancelledTelemetry(outcome.telemetry), routeTiming()),
      facts.attemptId,
    ))
    facts.signal.throwIfAborted()
  }
  if (ctx.agents.get(agent.id) !== agent) {
    recordDecision(ctx, session, rekeyDecision(
      outcome.telemetry === undefined
        ? undefined
        : settledTelemetry(outcome.telemetry, routeTiming()),
      facts.attemptId,
    ))
    throw new RemoteError(
      'session/not-found',
      `session "${agent.id}" was disposed during first-prompt routing`,
      { sessionId: agent.id },
    )
  }

  let selection: Readonly<ModelSelection>
  let adjusted: FirstTaskDecisionOutcome
  let manual: boolean
  for (;;) {
    const current = agent.model.current() ?? baseline
    manual = agent.model.selectionSource() === 'manual'
    if (manual || !sameSelection(current, baseline)) {
      // The owner's choice made while the native call was pending wins over the
      // stale answer; the Decision still reports its own usage and blocking.
      selection = current
      adjusted = {
        ...outcome,
        selection: current,
        status: 'disabled',
        ...outcome.telemetry === undefined ? {} : {
          telemetry: rejectedTelemetry(outcome.telemetry, 'selection_changed'),
        },
      }
    } else {
      selection = outcome.selection
      adjusted = outcome
    }
    if (!hasImage || sameSelection(selection, baseline)) break
    // The capability answer belongs to the selection read above. A reselection
    // during the query restarts the check for that newer intent instead of
    // committing an answer about a model the user no longer selected.
    const compatible = await supportsImages(ctx, selection, facts.signal)
    if (facts.signal.aborted) {
      recordDecision(ctx, session, rekeyDecision(
        adjusted.telemetry === undefined
          ? undefined
          : settledTelemetry(cancelledTelemetry(adjusted.telemetry), routeTiming()),
        facts.attemptId,
      ))
      facts.signal.throwIfAborted()
    }
    const latest = agent.model.current() ?? baseline
    const latestManual = agent.model.selectionSource() === 'manual'
    if (latestManual !== manual || !sameSelection(latest, current)) continue
    if (compatible) break
    // An automation-chosen route falls back to the baseline the intake checked;
    // the manual route is the user's own choice, so it fails the submission.
    if (manual) {
      recordDecision(ctx, session, rekeyDecision(
        adjusted.telemetry === undefined
          ? undefined
          : settledTelemetry(adjusted.telemetry, routeTiming()),
        facts.attemptId,
      ))
      throw new RemoteError(
        'session/attachment-invalid',
        `Model "${selection.model}" does not support image input.`,
        { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' },
      )
    }
    selection = baseline
    adjusted = {
      ...outcome,
      selection: baseline,
      status: 'fallback',
      ...outcome.telemetry === undefined ? {} : {
        telemetry: rejectedTelemetry(outcome.telemetry, 'input_modality_incompatible'),
      },
    }
    break
  }

  const timing = routeTiming()
  if (adjusted.telemetry !== undefined) {
    adjusted = { ...adjusted, telemetry: settledTelemetry(adjusted.telemetry, timing) }
  }
  if (facts.signal.aborted) {
    recordDecision(ctx, session, rekeyDecision(
      adjusted.telemetry === undefined ? undefined : cancelledTelemetry(adjusted.telemetry),
      facts.attemptId,
    ))
    facts.signal.throwIfAborted()
  }
  recordDecision(ctx, session, adjusted.telemetry)
  // Bind even a disabled or fallback outcome: the first loop step reuses this
  // request's decision instead of asking again.
  routing.bindTaskStart(agent, {
    selection: adjusted.selection,
    status: adjusted.status,
    ...adjusted.decisionId === undefined ? {} : { decisionId: adjusted.decisionId },
    ...adjusted.telemetry === undefined ? {} : { telemetry: adjusted.telemetry },
  })
  if (!sameSelection(selection, agent.model.current() ?? baseline)) {
    // A routed selection is host-owned, never a user lock. `manual` reselections
    // were already handled above, and `configured` is ignored under a manual lock.
    agent.model.select(selection, { source: 'configured' })
  }
  return {
    selection,
    baseline,
    manual,
    blockingMs: timing.blockingMs,
    decision: {
      status: adjusted.status,
      ...adjusted.decisionId === undefined ? {} : { decisionId: adjusted.decisionId },
      ...adjusted.telemetry === undefined ? {} : { telemetry: adjusted.telemetry },
    },
  }
}

/** Join the text blocks of one submitted prompt for the Decision task.
 * @param content - admitted prompt parts.
 * @returns the concatenated text, or an empty string for an attachment-only prompt.
 */
export function promptText(content: readonly { readonly type: string; readonly text?: string }[]): string {
  return content.flatMap(part => part.type === 'text' ? [part.text ?? ''] : []).join('\n')
}

/** Monotonic clock used to mark the accepted submission before the Decision.
 * @returns the host wall-clock acceptance time and the monotonic start mark.
 */
export function acceptedClock(): { readonly acceptedAt: number; readonly startedAt: number } {
  return { acceptedAt: Date.now(), startedAt: performance.now() }
}

/**
 * Build the settled task run for a submission that never received a turn.
 *
 * The elapsed time starts at the entry acceptance, so it includes attachment
 * admission and any Decision wait. Decision blocking is reported separately and
 * remains part of that elapsed time, never an addition on top of it.
 * @param accepted - entry acceptance captured before admission.
 * @param taskRunId - submission-scoped run identity, distinct from any turn run.
 * @param terminal - `aborted` for cancellation, `error` for a rejected submission.
 * @param decisionBlockingMs - monotonic milliseconds the Decision blocked, when it ran.
 * @returns a terminal task run with no turn number.
 */
export function attemptOutcome(
  accepted: { readonly acceptedAt: number; readonly startedAt: number },
  taskRunId: string,
  terminal: 'aborted' | 'error',
  decisionBlockingMs: number,
): TaskRunTiming {
  return {
    taskRunId,
    acceptedAt: accepted.acceptedAt,
    endedAt: Date.now(),
    terminalState: terminal,
    taskElapsedMs: Math.max(0, Math.round(performance.now() - accepted.startedAt)),
    incomplete: false,
    decisionBlockingMs: { task_start: Math.max(0, Math.round(decisionBlockingMs)), agent_loop: 0 },
    decisions: [],
  }
}
