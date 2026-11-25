/**
 * Single replay-aware token-meter service for request and surface pressure.
 *
 * @module @deepseek-ai/dsh-token-meter
 */

import { performance } from 'node:perf_hooks'
import { Context, Service } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-compaction-image-offload/projection'
import type {} from '@deepseek-ai/dsh-session-query'
import z from '@deepseek-ai/schemastery'
import type { LlmImageRequestPricing, LlmRuntime, Message, TokenUsage } from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type {
  EpochHeader,
  Session,
  SessionEvent,
  SessionSeq as SessionSeqType,
  SessionLogOffset as SessionLogOffsetType,
} from '@deepseek-ai/dsh-session'
import {
  canonicalHeader,
  headerEquals,
  isSurfaceEvent,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {
  ContextPressureProjection,
  DecisionTelemetryRecord,
  ModelUsageBySessionProjection,
  TaskRunStart,
  TaskRunTiming,
  TokenMeasurement,
  TokenMeasurementBaseline,
  TokenMeterConfig,
} from './types.ts'
import { contextBreakdownProjectionDefinition } from './breakdown-projection.ts'
import { contextPressureProjectionDefinition, tokenUsageProjectionDefinition } from './usage-projection.ts'
import type { ContextPressureState } from './usage-projection.ts'
import { estimateMessage, estimateToolsTokens } from './estimate.ts'
import { advanceMeasurement, measurementProjectionDefinition } from './measurement-projection.ts'
import type { MeasurementState } from './measurement-projection.ts'
import { commitSurfaceTokens, planSurfaceTokens } from './surface-fold.ts'
import type { MeterSurfaceNode } from './surface-fold.ts'
import { priceSurface } from './route-pricing.ts'
import { modelUsageBySessionProjectionDefinition, modelUsageView } from './model-usage-projection.ts'
import type { ModelUsageState } from './model-usage-projection.ts'
import {
  mergeDecisionRecords,
  TaskRunClock,
  taskTerminalState,
  taskTimingProjectionDefinition,
  taskTimingRuns,
  validateDecisionTelemetryRecord,
  validateTaskRunTiming,
} from './task-timing.ts'
import type { TaskRunClockOptions, TaskTimingState } from './task-timing.ts'
import { buildConversationUsage } from './conversation-usage.ts'
import type { ConversationUsage } from './conversation-usage.ts'

export type * from './types.ts'
export type { TaskRunClockOptions } from './task-timing.ts'

/** Acceptance and monotonic start captured when one queued message enters the inbox. */
interface PendingTaskClock {
  readonly acceptedAt: number
  readonly startedAt: number
}

/** Process-local timing state for one Session; durable facts come from its log. */
interface SessionTaskClocks {
  /** Queued `next-turn` message ids in inbox order. */
  readonly pendingIds: string[]
  /** Insertion facts keyed by message id, until a turn claims the message. */
  readonly pending: Map<string, PendingTaskClock>
  /** Running turn clocks keyed by turn number. */
  readonly active: Map<number, TaskRunClock>
  /** Aborted queued runs awaiting their microtask append, cancelable by a steer. */
  readonly scheduled: Map<string, TaskRunTiming>
  /** Host-declared acceptance that may precede the inbox splice. */
  readonly host: Map<number, PendingTaskClock>
}

/** Rebuildable positional prices, excluded from projection checkpoints. */
interface ReplayState {
  consumedEvents: SessionLogOffsetType
  surface: MeterSurfaceNode[]
  header: { seq: SessionSeqType | null; value: EpochHeader } | undefined
  anchorHeader: { seq: SessionSeqType | null; value: EpochHeader } | undefined
  anchorNodes: readonly MeterSurfaceNode[]
  /** Preserve synchronous construction-time reads before registration completes. */
  pendingMeasurement: MeasurementState
}

/** Compare optional timestamps, keeping the earliest observed value. */
function minimum(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right
  if (right === undefined) return left
  return Math.min(left, right)
}

/** Sum disjoint provider usage buckets without double-counting reasoning output. */
function usageTokens(usage: TokenUsage): number {
  return usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
    + usage.outputTokens
}

/** Compare optional envelopes so a headerless estimate can track later surface deltas. */
function optionalHeaderEquals(
  left: EpochHeader | undefined,
  right: EpochHeader | undefined,
): boolean {
  if (left === undefined || right === undefined) return left === right
  return headerEquals(left, right)
}

/** Reject stale or misspelled keys before defaults can hide them. */
function validateConfigKeys(config: TokenMeterConfig): void {
  for (const key of Object.keys(config)) {
    throw new Error(`TokenMeterConfig: unknown key "${key}" (no settings are supported)`)
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tokenMeter: TokenMeter
  }
}

/** Replay owner for one service-wide estimator and isolated per-session folds. */
export class TokenMeter extends Service {
  // Schemastery preserves untrusted loader keys on an empty object schema;
  // the public type excludes settings while validateConfigKeys rejects them.
  static Config: z<TokenMeterConfig> = z.object({}) as unknown as z<TokenMeterConfig>

  static inject = ['sessionProjections']

  private readonly states = new WeakMap<Session, ReplayState>()
  private readonly taskClocks = new WeakMap<Session, SessionTaskClocks>()
  private measurementProjectionHandle: ProjectionHandle<MeasurementState> | undefined
  private contextPressureProjectionHandle!: ProjectionHandle<ContextPressureState>
  private modelUsageProjectionHandle!: ProjectionHandle<ModelUsageState>
  private taskTimingProjectionHandle!: ProjectionHandle<TaskTimingState>

  constructor(ctx: Context, config: TokenMeterConfig = {}) {
    super(ctx, 'tokenMeter')
    validateConfigKeys(config)
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    this.measurementProjectionHandle = await ctx.sessionProjections.register(measurementProjectionDefinition)
    await ctx.sessionProjections.register(tokenUsageProjectionDefinition)
    this.modelUsageProjectionHandle = await ctx.sessionProjections.register(modelUsageBySessionProjectionDefinition)
    this.taskTimingProjectionHandle = await ctx.sessionProjections.register(taskTimingProjectionDefinition)
    this.contextPressureProjectionHandle = await ctx.sessionProjections.register(contextPressureProjectionDefinition)
    await ctx.sessionProjections.register(contextBreakdownProjectionDefinition)

    // Readers catch up independently, while eager observation bounds ordinary
    // read latency without creating state for sessions no consumer has read.
    ctx.on('session/event', (session, event) => {
      if (this.states.has(session)) this._sync(session)
      this._observeTaskClock(session, event)
    })
  }

  /**
   * Read the latest logged provider prompt size and route capacity.
   * @param session - Session whose committed usage and request capacity are read.
   * @returns context pressure; fields remain absent until their source events are recorded.
   */
  contextPressure(session: Session): Pick<ContextPressureProjection, 'pressureTokens' | 'contextWindow'> {
    const { pressureTokens, contextWindow } = this.contextPressureProjectionHandle.stateOf(session)
    return {
      ...pressureTokens === undefined ? {} : { pressureTokens },
      ...contextWindow === undefined ? {} : { contextWindow },
    }
  }

  /**
   * Read one Session's settled usage by actual provider/model.
   * @param session - Session whose own durable log is read; fork-inherited events are excluded.
   * @returns route rows plus the explicit unattributed row.
   */
  modelUsage(session: Session): ModelUsageBySessionProjection {
    return modelUsageView(this.modelUsageProjectionHandle.stateOf(session))
  }

  /**
   * Aggregate one conversation root and its delegated subagent descendants.
   * Live children read their own projections; completed children that are no
   * longer live are read through `sessionQuery` when that service is mounted.
   * @param root - conversation root Session; parent and sibling Sessions are not included.
   * @param signal - cancellation of persisted child listing and reads.
   * @returns root/delegated model rows and explicit external/unavailable coverage.
   */
  conversationUsage(root: Session, signal?: AbortSignal): Promise<ConversationUsage> {
    return buildConversationUsage(root, {
      sessions: this.ctx.get('sessions'),
      readUsage: session => this.modelUsage(session),
      projections: this.ctx.sessionProjections,
      query: this.ctx.get('sessionQuery'),
    }, signal)
  }

  /**
   * Read durable task timing and persisted Decision diagnostics.
   * @param session - Session whose durable telemetry log is read.
   * @returns task runs in acceptance order; an open run is marked incomplete.
   */
  taskRuns(session: Session): readonly TaskRunTiming[] {
    return taskTimingRuns(this.taskTimingProjectionHandle.stateOf(session))
  }

  /**
   * Persist an entry-level acceptance time that may precede the durable record
   * of its task. The `turn` form seeds that turn's run; the `messageId` form
   * seeds the queued input acceptance that `agent/inbox/spliced` and the turn
   * claiming the message inherit.
   * @param session - Session that owns the submission.
   * @param start - turn or message identity, acceptance timestamp, and any monotonic start captured before a pre-turn wait.
   */
  recordTaskStart(session: Session, start: TaskRunStart): void {
    const clocks = this._taskClocks(session)
    if ('messageId' in start) {
      const previous = clocks.pending.get(start.messageId)
      clocks.pending.set(start.messageId, {
        acceptedAt: minimum(previous?.acceptedAt, start.acceptedAt) ?? start.acceptedAt,
        startedAt: minimum(previous?.startedAt, start.startedAt ?? this.taskNow()) ?? this.taskNow(),
      })
      return
    }
    const previous = clocks.host.get(start.turn)
    const observedStartedAt = start.startedAt ?? this.taskNow()
    clocks.host.set(start.turn, {
      acceptedAt: previous === undefined ? start.acceptedAt : Math.min(previous.acceptedAt, start.acceptedAt),
      startedAt: previous === undefined
        ? observedStartedAt
        : Math.min(previous.startedAt, observedStartedAt),
    })
    const taskRunId = `turn:${start.turn}`
    session.appendIgnorable('task/telemetry', {
      taskRunId,
      turn: start.turn,
      acceptedAt: start.acceptedAt,
      terminalState: 'running',
      incomplete: true,
      decisionBlockingMs: { task_start: 0, agent_loop: 0 },
      decisions: [],
    })
  }

  /**
   * Persist an entry-level task outcome that has no durable turn, such as a
   * submission cancelled while queued.
   * @param session - Session that owns the submission.
   * @param run - caller-measured accepted/ended times and terminal state.
   */
  recordTaskOutcome(session: Session, run: TaskRunTiming): void {
    session.appendIgnorable('task/telemetry', validateTaskRunTiming(run))
  }

  /**
   * Persist one Decision diagnostic record. Re-recording the same
   * `decisionId` replaces the prior record. A record that arrives while its
   * turn clock is live also joins that clock's final snapshot.
   * @param session - Session that owns the task run.
   * @param record - caller-measured route, usage, stage, and blocking facts.
   */
  recordDecisionTelemetry(session: Session, record: DecisionTelemetryRecord): void {
    const validated = validateDecisionTelemetryRecord(record)
    session.appendIgnorable('decision/telemetry', validated)
    const clocks = this._taskClocks(session)
    for (const clock of clocks.active.values()) {
      if (clock.taskRunId === validated.taskRunId) clock.recordDecision(validated)
    }
  }

  /**
   * Read persisted Decision diagnostics for one Session, including records
   * that arrived before their task run existed.
   * @param session - Session whose diagnostic records are read.
   * @returns records sorted by start time and then decision id.
   */
  decisionTelemetry(session: Session): readonly DecisionTelemetryRecord[] {
    const state = this.taskTimingProjectionHandle.stateOf(session)
    return [...mergeDecisionRecords([
      ...taskTimingRuns(state).flatMap(run => run.decisions),
      ...state.pendingDecisions,
    ])].sort((left, right) => left.startedAt - right.startedAt || left.decisionId.localeCompare(right.decisionId))
  }

  /** Monotonic source for live task elapsed; tests override for deterministic clocks. */
  protected taskNow(): number {
    return performance.now()
  }

  /** Wall source for durable task timestamps; tests override to simulate a rollback. */
  protected taskWallNow(): number {
    return Date.now()
  }

  /**
   * Create the clock for one accepted task.
   * @param taskRunId - turn or queued-submission identity.
   * @param options - optional acceptance and monotonic start captured earlier.
   * @returns a clock bound to this service's timing sources.
   */
  protected createTaskClock(taskRunId: string, options: TaskRunClockOptions = {}): TaskRunClock {
    return new TaskRunClock(taskRunId, {
      now: () => this.taskNow(),
      wallNow: () => this.taskWallNow(),
      ...options,
    })
  }

  /** Read or create one Session's process-local clock state. */
  private _taskClocks(session: Session): SessionTaskClocks {
    let clocks = this.taskClocks.get(session)
    if (clocks === undefined) {
      clocks = {
        pendingIds: [],
        pending: new Map(),
        active: new Map(),
        scheduled: new Map(),
        host: new Map(),
      }
      this.taskClocks.set(session, clocks)
    }
    return clocks
  }

  /** Advance task clocks from one durable event without appending during its dispatch. */
  private _observeTaskClock(session: Session, event: SessionEvent): void {
    if (event.type === 'agent/inbox/spliced') {
      this._observeInbox(session, event)
      return
    }
    if (event.type === 'turn/start') {
      this._startTurnClock(session, event.data.turn)
      return
    }
    if (event.type !== 'turn/end' || event.data.reason.kind === 'forked') return
    const terminal = taskTerminalState(event.data.reason)
    if (terminal !== 'running') this._finishTurnClock(session, event.data.turn, terminal)
  }

  /** Track queued acceptance and finish a clock when a queued message is canceled. */
  private _observeInbox(
    session: Session,
    event: SessionEvent & { type: 'agent/inbox/spliced' },
  ): void {
    const clocks = this._taskClocks(session)
    const { target, start, removedCount = 0, inserted, outcome } = event.data
    const insertedIds = inserted.map(message => message.id as string)
    if (target === 'next-step') {
      for (const id of insertedIds) {
        clocks.scheduled.delete(id)
        clocks.pending.delete(id)
      }
      return
    }

    const removed = clocks.pendingIds.slice(start, start + removedCount)
    clocks.pendingIds.splice(start, removedCount, ...insertedIds)
    for (const id of removed) {
      if (insertedIds.includes(id)) continue
      if (outcome !== 'canceled') {
        clocks.pending.delete(id)
        clocks.scheduled.delete(id)
        continue
      }
      const pending = clocks.pending.get(id)
      if (pending === undefined) continue
      const clock = this.createTaskClock(`submit:${id}`, pending)
      clock.finish('aborted')
      this._scheduleQueuedAbort(session, clocks, id, clock.snapshot())
    }
    for (const id of insertedIds) {
      if (clocks.pending.has(id)) {
        clocks.scheduled.delete(id)
        continue
      }
      const aborted = clocks.scheduled.get(id)
      if (aborted === undefined) {
        clocks.pending.set(id, { acceptedAt: this.taskWallNow(), startedAt: this.taskNow() })
        continue
      }
      clocks.scheduled.delete(id)
      clocks.pending.set(id, { acceptedAt: aborted.acceptedAt, startedAt: this.taskNow() })
    }
  }

  /** Open a turn clock, inheriting the queue's acceptance and monotonic start. */
  private _startTurnClock(session: Session, turn: number): void {
    const clocks = this._taskClocks(session)
    if (clocks.active.has(turn)) return
    const firstId = clocks.pendingIds[0]
    const pending = firstId === undefined ? undefined : clocks.pending.get(firstId)
    const host = clocks.host.get(turn)
    clocks.host.delete(turn)
    if (firstId !== undefined) clocks.pending.delete(firstId)
    const acceptedAt = minimum(pending?.acceptedAt, host?.acceptedAt) ?? this.taskWallNow()
    const startedAt = minimum(pending?.startedAt, host?.startedAt) ?? this.taskNow()
    clocks.active.set(turn, this.createTaskClock(`turn:${turn}`, { acceptedAt, startedAt }))
  }

  /** Finish one running turn clock and append its monotonic snapshot after dispatch. */
  private _finishTurnClock(
    session: Session,
    turn: number,
    terminal: Exclude<TaskRunTiming['terminalState'], 'running'>,
  ): void {
    const clocks = this._taskClocks(session)
    const clock = clocks.active.get(turn)
    if (clock === undefined) return
    clocks.active.delete(turn)
    clock.finish(terminal)
    this._queueTaskRun(session, { ...clock.snapshot(), turn })
  }

  /** Schedule an aborted queued run unless the same message is steered first. */
  private _scheduleQueuedAbort(
    session: Session,
    clocks: SessionTaskClocks,
    messageId: string,
    run: TaskRunTiming,
  ): void {
    clocks.scheduled.set(messageId, run)
    queueMicrotask(() => {
      if (clocks.scheduled.get(messageId) !== run) return
      clocks.scheduled.delete(messageId)
      clocks.pending.delete(messageId)
      this._appendTaskRun(session, run)
    })
  }

  /** Append a task snapshot after the current dispatch unwinds; reentrant appends are rejected. */
  private _queueTaskRun(session: Session, run: TaskRunTiming): void {
    queueMicrotask(() => { this._appendTaskRun(session, run) })
  }

  /** Persist one task snapshot when its Session is still writable. */
  private _appendTaskRun(session: Session, run: TaskRunTiming): void {
    const sessions = this.ctx.get('sessions')
    if (sessions !== undefined && sessions.get(session.id) !== session) return
    try {
      session.appendIgnorable('task/telemetry', validateTaskRunTiming(run))
    } catch (error: unknown) {
      this.ctx.logger.warn(
        `token-meter: task timing for "${run.taskRunId}" was not persisted: `
        + (error instanceof Error ? error.message : String(error)),
      )
    }
  }

  /**
   * Measure current request pressure and surface through the durable tail.
   *
   * The effective envelope's routed provider/model selects the request-image
   * pricing every node is priced under: a route whose adapter declares image
   * pricing charges each retained image its visual tokens plus its
   * model-visible text, while other routes keep the fixed heuristic. Provider
   * usage is reused only when the latest successful call's canonical request
   * envelope matches `requestHeader` and its total is no lower than that
   * call's full route-priced anchor; otherwise the complete envelope and
   * surface are repriced. The anchor includes all surface nodes immediately
   * before the assistant message, including inputs admitted after step/start.
   *
   * `requestHeader` replaces the latest logged envelope for pressure and node
   * pricing; the node set always describes the current session surface. Every
   * call clones those positional nodes, so measurement is O(surface).
   *
   * @param session - session to replay through its current durable tail.
   * @param requestHeader - optional effective request envelope replacing the latest logged header.
   * @returns a detached deeply immutable pressure and surface measurement.
   */
  measure(session: Session, requestHeader?: EpochHeader): TokenMeasurement {
    const { prices: state, measurement } = this._sync(session)
    const header = requestHeader === undefined
      ? this._cachedHeader(state, measurement.headerSeq)
      : canonicalHeader(requestHeader)
    const pricing = this._routeImagePricing(header)
    const fileText = this._fileRequestText()
    const surface = priceSurface(state.surface, pricing, fileText)
    const anchor = measurement.anchor

    let baseline: TokenMeasurementBaseline
    let surfaceDeltaTokens: number
    if (anchor !== null && optionalHeaderEquals(this._cachedHeader(state, anchor.headerSeq), header)) {
      // Matching headers share one route, so the anchored snapshot reprices
      // under the same pricing as the current surface and the signed delta
      // compares like with like.
      const anchorSurfaceTokens = priceSurface(state.anchorNodes, pricing, fileText).surfaceTokens
        + anchor.assistantTokens
      const estimatedAnchorTokens = estimateToolsTokens(header) + anchorSurfaceTokens
      const usage = anchor.usage
      // Signed heuristic deltas remain conservative only from an anchor
      // that is at least as large as the matching full heuristic price.
      baseline = usage !== null && usageTokens(usage) >= estimatedAnchorTokens
        ? { kind: 'usage', tokens: usageTokens(usage), usage }
        : { kind: 'estimated', tokens: estimatedAnchorTokens }
      surfaceDeltaTokens = surface.surfaceTokens - anchorSurfaceTokens
    } else if (header === undefined && surface.surfaceTokens === 0) {
      baseline = { kind: 'none', tokens: 0 }
      surfaceDeltaTokens = 0
    } else {
      baseline = {
        kind: 'estimated',
        tokens: estimateToolsTokens(header) + surface.surfaceTokens,
      }
      surfaceDeltaTokens = 0
    }

    return deepFreeze(structuredClone({
      logRevision: state.consumedEvents,
      baseline,
      surfaceDeltaTokens,
      totalTokens: Math.max(0, baseline.tokens + surfaceDeltaTokens),
      surfaceTokens: surface.surfaceTokens,
      nodes: surface.nodes,
    }))
  }

  /** Resolve the routed model's image pricing, when the llm service and route declare one. */
  private _routeImagePricing(header: EpochHeader | undefined): LlmImageRequestPricing | undefined {
    const config = header?.config
    if (config === undefined) return undefined
    return this.ctx.get('llm')?.imageRequestPricing(config.provider, config.model)
  }

  /** Resolve request-time file projection when an LLM service is mounted. */
  private _fileRequestText(): (
    (ref: Parameters<LlmRuntime['fileRequestText']>[0]) => string
  ) | undefined {
    const llm = this.ctx.get('llm')
    return llm === undefined ? undefined : ref => llm.fileRequestText(ref)
  }

  /**
   * Heuristically price one model-visible message (instance face of the pure
   * `estimateMessage` export from `estimate.ts`).
   * @param message - message to price without mutation.
   * @returns content and role-framing tokens under the fixed service heuristic.
   */
  estimateMessage(message: Message): number {
    return estimateMessage(message)
  }

  /** Resolve one of the two header payloads retained by the rebuildable price cache. */
  private _cachedHeader(state: ReplayState, seq: SessionSeqType | null): EpochHeader | undefined {
    if (seq === null) return undefined
    if (state.header?.seq === seq) return state.header.value
    return state.anchorHeader?.value
  }

  /** Catch rebuildable prices up to the current durable tail. */
  private _sync(session: Session, useProjection = true): { prices: ReplayState; measurement: MeasurementState } {
    let state = this.states.get(session)
    if (state === undefined) {
      state = {
        consumedEvents: SessionLogOffset(0),
        surface: [],
        header: undefined,
        anchorHeader: undefined,
        anchorNodes: [],
        pendingMeasurement: measurementProjectionDefinition.init(),
      }
      this.states.set(session, state)
    }
    const projected = useProjection ? this.measurementProjectionHandle?.stateOf(session) : undefined
    while (state.consumedEvents < session.seq) {
      // Cold price caches may replay resident history.
      // oxlint-disable-next-line typescript/no-non-null-assertion, typescript/no-deprecated
      const event = session.eventAt(SessionSeq(state.consumedEvents))!
      const next = projected !== undefined
        ? undefined
        : measurementProjectionDefinition.apply(state.pendingMeasurement, event)
      const measurement = next ?? projected
      if (measurement?.invalidSeq === event.seq) {
        // Match the original assistant validation order before committing any prices.
        if (event.type === 'assistant/message') planSurfaceTokens(state.surface, event)
        advanceMeasurement(measurement, event)
      }
      this._foldEvent(state, event)
      if (next !== undefined) state.pendingMeasurement = next
      state.consumedEvents = SessionLogOffset(state.consumedEvents + 1)
    }
    if (projected !== undefined && (projected.headerSeq !== (state.header?.seq ?? null)
      || (projected.anchor !== null && projected.anchor.headerSeq !== (state.anchorHeader?.seq ?? null)))) {
      // A checkpoint reference must match the original journal. Discard the
      // rebuildable cache and use the same calculation from the beginning.
      this.states.delete(session)
      return this._sync(session, false)
    }
    // An initialized registration supplies `projected`; earlier reads keep the same pure fold locally.
    return { prices: state, measurement: projected ?? state.pendingMeasurement }
  }

  /** Update only discardable positional prices and the pre-assistant view. */
  private _foldEvent(state: ReplayState, event: SessionEvent): void {
    if (event.type === 'request/header') state.header = { seq: event.seq, value: canonicalHeader(event.data.header) }
    if (event.type === 'image/offload') {
      const offloaded = new Map(event.data.targets.map(target => [target.seq, new Set(target.imageIndexes)]))
      state.surface = state.surface.map((node) => {
        const indexes = offloaded.get(node.seq)
        if (indexes === undefined) return node
        return {
          ...node,
          images: node.images.map((image, index) => (indexes.has(index) ? { ...image, offloaded: true as const } : image)),
        }
      })
    }
    const plan = isSurfaceEvent(event) ? planSurfaceTokens(state.surface, event) : undefined
    if (event.type === 'assistant/message') {
      state.anchorNodes = [...state.surface]
      state.anchorHeader = state.header
    }
    if (plan !== undefined) commitSurfaceTokens(state.surface, plan)
  }
}

export default TokenMeter
