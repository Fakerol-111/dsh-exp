/**
 * Durable per-turn task timing plus durable Decision diagnostics.
 *
 * Task start/end come from the existing turn events; an entry-level
 * `task/telemetry` snapshot can move the accepted time before `turn/start` or
 * record a submission that never received a turn. `decision/telemetry`
 * records are ignorable log-only events so an older reader can skip them
 * without changing model history.
 */

import { z } from 'zod'
import { performance } from 'node:perf_hooks'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {
  DecisionDiagnostic,
  DecisionTelemetryRecord,
  DecisionUsage,
  TaskRunTiming,
  TaskTerminalState,
} from './projection.ts'

const terminalStateSchema = z.enum([
  'running',
  'completed',
  'aborted',
  'blocked',
  'error',
  'max-tokens',
  'incomplete',
])

const decisionUsageSchema: z.ZodType<DecisionUsage> = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative().optional(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
}).strict().superRefine((usage, ctx) => {
  if (usage.reasoningTokens !== undefined && usage.outputTokens !== undefined
    && usage.reasoningTokens > usage.outputTokens) {
    ctx.addIssue({
      code: 'custom',
      path: ['reasoningTokens'],
      message: 'reasoningTokens must not exceed outputTokens',
    })
  }
  if (usage.totalTokens === undefined) return
  const knownPrompt = usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
  if (usage.totalTokens < knownPrompt + (usage.outputTokens ?? 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['totalTokens'],
      message: 'totalTokens is below the reported prompt and output buckets',
    })
  }
}).transform(({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  totalTokens,
  reasoningTokens,
}) => ({
  inputTokens,
  ...outputTokens === undefined ? {} : { outputTokens },
  ...cacheReadTokens === undefined ? {} : { cacheReadTokens },
  ...cacheWriteTokens === undefined ? {} : { cacheWriteTokens },
  ...totalTokens === undefined ? {} : { totalTokens },
  ...reasoningTokens === undefined ? {} : { reasoningTokens },
}))

const decisionDiagnosticSchema: z.ZodType<DecisionDiagnostic> = z.object({
  check: z.enum(['effort', 'route', 'handoff']),
  status: z.enum(['suggested', 'abstained', 'unavailable']),
  optionId: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
}).strict()

const decisionSchema: z.ZodType<DecisionTelemetryRecord> = z.object({
  decisionId: z.string().min(1),
  taskRunId: z.string().min(1),
  stage: z.enum(['task_start', 'agent_loop']),
  step: z.number().int().nonnegative().optional(),
  provider: z.string().min(1),
  model: z.string().min(1),
  usage: decisionUsageSchema.optional(),
  usageStatus: z.enum(['reported', 'missing']),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative(),
  blockingMs: z.number().int().nonnegative(),
  blocking: z.boolean(),
  outcome: z.enum(['applied', 'shadow', 'abstained', 'unavailable']),
  rejectionCode: z.string().min(1).optional(),
  diagnostics: z.array(decisionDiagnosticSchema).optional(),
}).strict().superRefine((record, ctx) => {
  if (record.usageStatus === 'reported' && record.usage === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['usage'],
      message: "usageStatus 'reported' requires usage counts",
    })
  }
  if (record.usageStatus === 'missing' && record.usage !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['usage'],
      message: "usageStatus 'missing' must omit usage counts",
    })
  }
}).transform(({
  decisionId,
  taskRunId,
  stage,
  step,
  provider,
  model,
  usage,
  usageStatus,
  startedAt,
  endedAt,
  blockingMs,
  blocking,
  outcome,
  rejectionCode,
  diagnostics,
}) => ({
  decisionId,
  taskRunId,
  stage,
  ...step === undefined ? {} : { step },
  provider,
  model,
  ...usage === undefined ? {} : { usage },
  usageStatus,
  startedAt,
  endedAt,
  blockingMs,
  blocking,
  outcome,
  ...rejectionCode === undefined ? {} : { rejectionCode },
  ...diagnostics === undefined ? {} : { diagnostics },
}))

const blockingSchema = z.object({
  task_start: z.number().int().nonnegative(),
  agent_loop: z.number().int().nonnegative(),
}).strict()

const runSchema: z.ZodType<TaskRunTiming> = z.object({
  taskRunId: z.string().min(1),
  turn: z.number().int().nonnegative().optional(),
  acceptedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().optional(),
  terminalState: terminalStateSchema,
  taskElapsedMs: z.number().int().nonnegative().optional(),
  incomplete: z.boolean(),
  decisionBlockingMs: blockingSchema,
  decisions: z.array(decisionSchema),
}).strict().transform(({
  taskRunId,
  turn,
  acceptedAt,
  endedAt,
  terminalState,
  taskElapsedMs,
  incomplete,
  decisionBlockingMs,
  decisions,
}) => ({
  taskRunId,
  ...turn === undefined ? {} : { turn },
  acceptedAt,
  ...endedAt === undefined ? {} : { endedAt },
  terminalState,
  ...taskElapsedMs === undefined ? {} : { taskElapsedMs },
  incomplete,
  decisionBlockingMs,
  decisions,
}))

type TaskRunState = z.infer<typeof runSchema>

/**
 * Validate and normalize one Decision telemetry record before it enters the log.
 * Absent native usage buckets remain absent rather than becoming zero.
 * @param record - caller-supplied Decision record.
 * @returns a detached record with undefined optional fields removed.
 * @throws when a count is negative, non-integer, or internally inconsistent.
 */
export function validateDecisionTelemetryRecord(record: DecisionTelemetryRecord): DecisionTelemetryRecord {
  return decisionSchema.parse(record)
}

/**
 * Validate and normalize one task-run telemetry snapshot before it enters the log.
 * @param run - caller-supplied task run.
 * @returns a detached run with undefined optional fields removed.
 * @throws when a count or Decision nested in the run is invalid.
 */
export function validateTaskRunTiming(run: TaskRunTiming): TaskRunTiming {
  return runSchema.parse(run)
}

const submissionSchema = z.object({
  messageId: z.string().min(1),
  acceptedAt: z.number().int().nonnegative(),
}).strict()

type Submission = z.infer<typeof submissionSchema>

const stateSchema = z.object({
  inheritedEventCount: z.number().int().nonnegative(),
  runs: z.array(runSchema),
  pendingDecisions: z.array(decisionSchema),
  /** Accepted `next-turn` input not yet claimed by a turn, in inbox order. */
  nextTurn: z.array(z.string().min(1)),
  /** Acceptance time for each pending task submission, keyed by message id. */
  pendingSubmissions: z.array(submissionSchema),
}).strict()

/** Persisted fold state for durable task timing and Decision diagnostics. */
type TaskTimingState = z.infer<typeof stateSchema>
export type { TaskTimingState }

const viewSchema: z.ZodType<readonly TaskRunTiming[]> = z.array(runSchema)

const taskRunIdFor = (turn: number): string => `turn:${turn}`
const submittedRunId = (messageId: string): string => `submit:${messageId}`

function submissionOf(
  submissions: readonly Submission[],
  messageId: string,
): Submission | undefined {
  return submissions.find(submission => submission.messageId === messageId)
}

function elapsedBetween(start: number, end: number): number | undefined {
  return end >= start ? end - start : undefined
}

function queuedAbortRun(submission: Submission, endedAt: number): TaskRunState {
  const elapsed = elapsedBetween(submission.acceptedAt, endedAt)
  return {
    taskRunId: submittedRunId(submission.messageId),
    acceptedAt: submission.acceptedAt,
    endedAt,
    terminalState: 'aborted',
    ...elapsed === undefined ? {} : { taskElapsedMs: elapsed },
    incomplete: false,
    decisionBlockingMs: { task_start: 0, agent_loop: 0 },
    decisions: [],
  }
}

function reasonToState(reason: { kind: string }): TaskTerminalState {
  switch (reason.kind) {
    case 'completed':
    case 'aborted':
    case 'blocked':
    case 'error':
    case 'max-tokens':
      return reason.kind
    case 'interrupted':
      return 'incomplete'
    default:
      return 'incomplete'
  }
}

/**
 * Map one turn-end reason to a durable task terminal state.
 * @param reason - turn-end reason recorded on the Session.
 * @returns the matching task terminal state.
 */
export function taskTerminalState(reason: { kind: string }): TaskTerminalState {
  return reasonToState(reason)
}

function blockingOf(decisions: readonly DecisionTelemetryRecord[]): TaskRunTiming['decisionBlockingMs'] {
  const blocking = decisions.filter(record => record.blocking)
  return {
    task_start: blocking
      .filter(record => record.stage === 'task_start')
      .reduce((sum, record) => sum + record.blockingMs, 0),
    agent_loop: blocking
      .filter(record => record.stage === 'agent_loop')
      .reduce((sum, record) => sum + record.blockingMs, 0),
  }
}

function mergeDecisions(
  records: readonly DecisionTelemetryRecord[],
): readonly DecisionTelemetryRecord[] {
  const byId = new Map<string, DecisionTelemetryRecord>()
  for (const record of records) byId.set(record.decisionId, record)
  return [...byId.values()]
    .sort((left, right) => left.startedAt - right.startedAt || left.decisionId.localeCompare(right.decisionId))
}

function timingFromRun(run: TaskRunState): TaskRunTiming {
  return {
    ...run,
    decisions: run.decisions,
  }
}

function runFromTiming(run: TaskRunTiming): TaskRunState {
  const decisions = mergeDecisions(run.decisions)
  return {
    taskRunId: run.taskRunId,
    ...run.turn === undefined ? {} : { turn: run.turn },
    acceptedAt: run.acceptedAt,
    ...run.endedAt === undefined ? {} : { endedAt: run.endedAt },
    terminalState: run.terminalState,
    ...run.taskElapsedMs === undefined ? {} : { taskElapsedMs: run.taskElapsedMs },
    incomplete: run.incomplete,
    decisionBlockingMs: decisions.length === 0
      ? run.decisionBlockingMs
      : blockingOf(decisions),
    decisions: [...decisions],
  }
}

function upsertRun(runs: readonly TaskRunState[], run: TaskRunState): TaskRunState[] {
  const next = runs.filter(existing => existing.taskRunId !== run.taskRunId
    && (run.turn === undefined || existing.turn !== run.turn))
  next.push(run)
  return next.sort((left, right) => left.acceptedAt - right.acceptedAt || left.taskRunId.localeCompare(right.taskRunId))
}

function mergePending(
  state: TaskTimingState,
  taskRunId: string,
  decisions: readonly DecisionTelemetryRecord[],
): { decisions: DecisionTelemetryRecord[]; pending: DecisionTelemetryRecord[] } {
  const moving = state.pendingDecisions.filter(record => record.taskRunId === taskRunId)
  return {
    decisions: [...mergeDecisions([...decisions, ...moving])],
    pending: state.pendingDecisions.filter(record => record.taskRunId !== taskRunId),
  }
}

function submittedMessageId(taskRunId: string): string | undefined {
  const prefix = 'submit:'
  return taskRunId.startsWith(prefix) ? taskRunId.slice(prefix.length) : undefined
}

/**
 * Fold one durable inbox mutation. A canceled `next-turn` message becomes an
 * aborted submit run; a later `next-step` insertion of the same message means
 * it was steered instead, so that aborted run is withdrawn.
 */
function applyInboxSplice(
  state: TaskTimingState,
  event: SessionEvent & { type: 'agent/inbox/spliced' },
): TaskTimingState {
  const { target, start, removedCount = 0, inserted, outcome } = event.data
  const insertedIds = new Set<string>(inserted.map(message => message.id))
  if (target === 'next-step') {
    if (insertedIds.size === 0) return state
    const runs = state.runs.filter((run) => {
      const messageId = submittedMessageId(run.taskRunId)
      return messageId === undefined || !insertedIds.has(messageId)
    })
    return runs.length === state.runs.length ? state : { ...state, runs }
  }

  const removed = state.nextTurn.slice(start, start + removedCount)
  const nextTurn = state.nextTurn.toSpliced(start, removedCount, ...insertedIds)
  let runs = state.runs
  let submissions = state.pendingSubmissions
  if (outcome === 'canceled') {
    for (const messageId of removed) {
      const submission = submissionOf(submissions, messageId)
      if (submission !== undefined) runs = upsertRun(runs, queuedAbortRun(submission, event.time))
    }
  }
  submissions = submissions.filter(submission => !removed.includes(submission.messageId)
    || insertedIds.has(submission.messageId))
  for (const message of inserted) {
    if (submissionOf(submissions, message.id) !== undefined) continue
    const canceledRun = runs.find(run => run.taskRunId === submittedRunId(message.id) && run.turn === undefined)
    if (canceledRun === undefined) {
      submissions = [...submissions, { messageId: message.id, acceptedAt: event.time }]
      continue
    }
    runs = runs.filter(run => run !== canceledRun)
    submissions = [...submissions, { messageId: message.id, acceptedAt: canceledRun.acceptedAt }]
  }
  return { ...state, runs, nextTurn, pendingSubmissions: submissions }
}

/** Projection definition for durable turn and telemetry timing; `stateVersion` 3. */
export const taskTimingProjectionDefinition = {
  key: 'taskTiming',
  stateVersion: 3,
  stateSchema,
  init: (_header, inheritedEventCount) => ({
    inheritedEventCount,
    runs: [],
    pendingDecisions: [],
    nextTurn: [],
    pendingSubmissions: [],
  }),
  apply: (state, event) => {
    if (event.seq < state.inheritedEventCount) return state
    if (event.type === 'agent/inbox/spliced') return applyInboxSplice(state, event)
    if (event.type === 'task/telemetry') {
      const existing = state.runs.find(run => run.taskRunId === event.data.taskRunId)
      const pending = mergePending(state, event.data.taskRunId, event.data.decisions)
      const acceptedAt = existing === undefined
        ? event.data.acceptedAt
        : Math.min(existing.acceptedAt, event.data.acceptedAt)
      const incoming = runFromTiming({
        ...event.data,
        acceptedAt,
        decisions: mergeDecisions([
          ...pending.decisions,
          ...(existing?.decisions ?? []),
        ]),
      })
      const run = existing !== undefined && event.data.terminalState === 'running'
        && existing.terminalState !== 'running'
        ? {
          ...incoming,
          terminalState: existing.terminalState,
          ...existing.endedAt === undefined ? {} : { endedAt: existing.endedAt },
          ...existing.taskElapsedMs === undefined ? {} : { taskElapsedMs: existing.taskElapsedMs },
          incomplete: existing.incomplete,
        }
        : incoming
      return {
        ...state,
        runs: upsertRun(state.runs, run),
        pendingDecisions: pending.pending,
      }
    }
    if (event.type === 'decision/telemetry') {
      const record = event.data
      const index = state.runs.findIndex(run => run.taskRunId === record.taskRunId)
      if (index < 0) {
        const pending = mergeDecisions([
          ...state.pendingDecisions,
          record,
        ])
        return { ...state, pendingDecisions: [...pending] }
      }
      const current = state.runs[index]
      if (current === undefined) return state
      const decisions = mergeDecisions([...current.decisions, record])
      const run: TaskRunState = {
        ...current,
        decisions: [...decisions],
        decisionBlockingMs: blockingOf(decisions),
      }
      return {
        ...state,
        runs: upsertRun(state.runs, run),
      }
    }
    if (event.type === 'turn/start') {
      const taskRunId = taskRunIdFor(event.data.turn)
      const firstSubmission = state.nextTurn[0] === undefined
        ? undefined
        : submissionOf(state.pendingSubmissions, state.nextTurn[0])
      const acceptedAt = firstSubmission === undefined
        ? event.time
        : Math.min(event.time, firstSubmission.acceptedAt)
      const existing = state.runs.find(run => run.taskRunId === taskRunId)
      if (existing !== undefined) {
        if (existing.acceptedAt <= acceptedAt) return state
        return { ...state, runs: upsertRun(state.runs, { ...existing, acceptedAt }) }
      }
      const pending = mergePending(state, taskRunId, [])
      const run: TaskRunState = {
        taskRunId,
        turn: event.data.turn,
        acceptedAt,
        terminalState: 'running',
        incomplete: true,
        decisionBlockingMs: blockingOf(pending.decisions),
        decisions: pending.decisions,
      }
      return {
        ...state,
        runs: upsertRun(state.runs, run),
        pendingDecisions: pending.pending,
      }
    }
    if (event.type !== 'turn/end') return state
    if (event.data.reason.kind === 'forked') return state
    const taskRunId = taskRunIdFor(event.data.turn)
    const index = state.runs.findIndex(run => run.taskRunId === taskRunId)
    const terminalState = reasonToState(event.data.reason)
    if (index < 0) {
      const run: TaskRunState = {
        taskRunId,
        turn: event.data.turn,
        acceptedAt: event.time,
        endedAt: event.time,
        terminalState,
        incomplete: true,
        decisionBlockingMs: { task_start: 0, agent_loop: 0 },
        decisions: [],
      }
      return { ...state, runs: upsertRun(state.runs, run) }
    }
    const current = state.runs[index]
    if (current === undefined) return state
    const endedAt = event.time
    // A terminal run always reports elapsed; a backwards wall clock falls back
    // to zero until a monotonic task snapshot replaces it.
    const elapsed = terminalState === 'incomplete'
      ? elapsedBetween(current.acceptedAt, endedAt)
      : Math.max(0, endedAt - current.acceptedAt)
    const run: TaskRunState = {
      ...current,
      endedAt,
      terminalState,
      ...elapsed === undefined ? {} : { taskElapsedMs: elapsed },
      incomplete: terminalState === 'incomplete' || terminalState === 'running',
    }
    return { ...state, runs: upsertRun(state.runs, run) }
  },
  wire: {
    viewSchema,
    view: state => state.runs.map(timingFromRun),
    summary: false,
  },
} satisfies ProjectionDefinition<'taskTiming', TaskTimingState>

/**
 * Read durable runs, including their persisted Decision records.
 * @param state - folded task-timing state.
 * @returns task runs in acceptance order.
 */
export function taskTimingRuns(state: TaskTimingState): readonly TaskRunTiming[] {
  return state.runs.map(timingFromRun)
}

/**
 * Attach diagnostic records to the matching task runs for pure consumers.
 * @param runs - task runs to augment.
 * @param records - Decision records to merge by id.
 * @returns runs with merged decisions and recomputed blocking totals.
 */
export function withDecisionTelemetry(
  runs: readonly TaskRunTiming[],
  records: readonly DecisionTelemetryRecord[],
): readonly TaskRunTiming[] {
  const byTask = new Map<string, DecisionTelemetryRecord[]>()
  for (const record of records) {
    const list = byTask.get(record.taskRunId) ?? []
    list.push(record)
    byTask.set(record.taskRunId, list)
  }
  return runs.map((run) => {
    const decisions = mergeDecisions([
      ...run.decisions,
      ...(byTask.get(run.taskRunId) ?? []),
    ])
    return {
      ...run,
      decisions,
      decisionBlockingMs: blockingOf(decisions),
    }
  })
}

/**
 * Dedupe the same Decision settlement replayed more than once.
 * @param records - Decision records in log order.
 * @returns one record per decision id, ordered by start time.
 */
export function mergeDecisionRecords(
  records: readonly DecisionTelemetryRecord[],
): readonly DecisionTelemetryRecord[] {
  return mergeDecisions(records)
}

/** Clock injection for deterministic host timing tests. */
export interface TaskRunClockOptions {
  /** Monotonic elapsed-time source; defaults to `performance.now`. */
  readonly now?: () => number
  /** Wall-clock source used for durable timestamps; defaults to `Date.now`. */
  readonly wallNow?: () => number
  /** Acceptance wall time captured before this clock existed. */
  readonly acceptedAt?: number
  /** Monotonic start captured before this clock existed, such as a queue insertion. */
  readonly startedAt?: number
}

/**
 * Host-side task clock. It starts when the submission is accepted and keeps
 * total elapsed time separate from caller-measured Decision blocking.
 */
export class TaskRunClock {
  /** Caller-owned id, stable across retries and decisions. */
  readonly taskRunId: string
  readonly #now: () => number
  readonly #wallNow: () => number
  readonly #acceptedAt: number
  readonly #startedAt: number
  readonly #decisions = new Map<string, DecisionTelemetryRecord>()
  #endedAt: number | undefined
  #endedAtMonotonic: number | undefined
  #terminalState: TaskTerminalState = 'running'

  /**
   * @param taskRunId - caller-owned id, stable across retries and decisions.
   * @param options - injectable clocks for tests.
   */
  constructor(taskRunId: string, options: TaskRunClockOptions = {}) {
    this.taskRunId = taskRunId
    this.#now = options.now ?? (() => performance.now())
    this.#wallNow = options.wallNow ?? (() => Date.now())
    this.#acceptedAt = options.acceptedAt ?? this.#wallNow()
    this.#startedAt = options.startedAt ?? this.#now()
  }

  /**
   * Attach one Decision diagnostic; the same decision id replaces its prior record.
   * @param record - record whose `taskRunId` must match this clock.
   */
  recordDecision(record: DecisionTelemetryRecord): void {
    if (record.taskRunId !== this.taskRunId) {
      throw new Error(`decision "${record.decisionId}" belongs to task "${record.taskRunId}"`)
    }
    this.#decisions.set(record.decisionId, record)
  }

  /**
   * Close the task; `running` is not a valid terminal input.
   * @param terminalState - final terminal state.
   */
  finish(terminalState: Exclude<TaskTerminalState, 'running'>): void {
    if (this.#endedAt !== undefined) throw new Error(`task "${this.taskRunId}" is already finished`)
    this.#endedAt = this.#wallNow()
    this.#endedAtMonotonic = this.#now()
    this.#terminalState = terminalState
  }

  /**
   * Freeze the current timing and diagnostics into a task-run record.
   * @returns the current snapshot; elapsed time is absent while unfinished.
   */
  snapshot(): TaskRunTiming {
    const decisions = mergeDecisions([...this.#decisions.values()])
    const elapsed = this.#endedAtMonotonic === undefined
      ? undefined
      : Math.max(0, this.#endedAtMonotonic - this.#startedAt)
    return {
      taskRunId: this.taskRunId,
      acceptedAt: this.#acceptedAt,
      ...this.#endedAt === undefined ? {} : { endedAt: this.#endedAt },
      terminalState: this.#terminalState,
      ...elapsed === undefined ? {} : { taskElapsedMs: Math.round(elapsed) },
      incomplete: this.#terminalState === 'running' || this.#terminalState === 'incomplete',
      decisionBlockingMs: blockingOf(decisions),
      decisions,
    }
  }
}
