/**
 * Pure client-safe token-projection vocabulary.
 *
 * @module @deepseek-ai/dsh-token-meter/projection
 */

import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'
import type {} from '@deepseek-ai/dsh-session/types'

/**
 * Durable cumulative provider usage for a complete session log.
 *
 * The four buckets are disjoint. In particular, reasoning tokens are already
 * included in `outputTokens` and are not accumulated again.
 */
export interface TokenUsageProjection {
  uncachedInputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/** One actual provider/model route in a Session's settled usage. */
export interface ModelUsageRouteProjection {
  readonly provider: string
  readonly model: string
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  /** Present only when every reported attempt on this route supplied the bucket. */
  readonly cacheReadTokens?: number | undefined
  /** Present only when every reported attempt on this route supplied the bucket. */
  readonly cacheWriteTokens?: number | undefined
  /** Present only when every reported attempt supplied or safely derived a total. */
  readonly totalTokens?: number | undefined
  /** Output subset; present only when every reported attempt supplied it. */
  readonly reasoningTokens?: number | undefined
  /** Settlement events attributed to this route, including attempts without usage. */
  readonly attempts: number
  /** Attempts with a valid provider usage sample. */
  readonly usageReports: number
  /** Attempts without a valid usage sample. */
  readonly missingUsage: number
  readonly coverage: ModelUsageCoverage
}

/** Explicit coverage of a usage row; missing data is never reported as zero. */
export type ModelUsageCoverage = 'complete' | 'partial' | 'missing'

/** Usage that could not be attributed to a provider/model route. */
export interface ModelUsageUnattributedProjection {
  readonly attempts: number
  readonly usageReports: number
  readonly missingUsage: number
  /** Valid usage reports that had no verifiable route. */
  readonly missingRoute: number
}

/** Per-session provider/model usage used by conversation queries and diagnostics. */
export interface ModelUsageBySessionProjection {
  readonly routes: readonly ModelUsageRouteProjection[]
  readonly unattributed: ModelUsageUnattributedProjection
}

/** How one task run ended; a run without a durable closer is incomplete. */
export type TaskTerminalState =
  | 'running'
  | 'completed'
  | 'aborted'
  | 'blocked'
  | 'error'
  | 'max-tokens'
  | 'incomplete'

/**
 * Provider-native usage for one Decision call.
 *
 * Decision services may report only `input_tokens`. `outputTokens` and the
 * optional buckets stay absent when the provider did not report them; they are
 * never synthesized as zero.
 */
export interface DecisionUsage {
  readonly inputTokens: number
  readonly outputTokens?: number | undefined
  readonly cacheReadTokens?: number | undefined
  readonly cacheWriteTokens?: number | undefined
  readonly totalTokens?: number | undefined
  readonly reasoningTokens?: number | undefined
}

/**
 * One structured per-check Decision outcome.
 *
 * The field set is deliberately closed: it names a suggested option or a
 * rejection reason, never a raw native answer, tool argument, or output body.
 */
export interface DecisionDiagnostic {
  /** Judgment the diagnostic belongs to. */
  readonly check: 'effort' | 'route' | 'handoff'
  /** Whether the check proposed an option, abstained, or was unusable. */
  readonly status: 'suggested' | 'abstained' | 'unavailable'
  /** Proposed effort or candidate id; present only for a suggestion. */
  readonly optionId?: string | undefined
  /** Why the check abstained or was unavailable. */
  readonly reason?: string | undefined
}

/** One Decision call's diagnostic record, associated with its task and Session. */
export interface DecisionTelemetryRecord {
  readonly decisionId: string
  readonly taskRunId: string
  readonly stage: 'task_start' | 'agent_loop'
  /** Agent Loop step the Decision belongs to; absent for a task-start call. */
  readonly step?: number | undefined
  readonly provider: string
  readonly model: string
  readonly usage?: DecisionUsage | undefined
  readonly usageStatus: 'reported' | 'missing'
  readonly startedAt: number
  readonly endedAt: number
  /** Real synchronous blocking time; background shadow records use 0. */
  readonly blockingMs: number
  readonly blocking: boolean
  readonly outcome: 'applied' | 'shadow' | 'abstained' | 'unavailable'
  readonly rejectionCode?: string | undefined
  /** Structured per-check outcomes, including suggestions kept as diagnostics only. */
  readonly diagnostics?: readonly DecisionDiagnostic[] | undefined
}

/** Entry-level acceptance time that may precede the durable `turn/start`. */
/**
 * Entry-level acceptance the Host captured before its durable log names the task.
 *
 * A `turn` form seeds the run that turn will open. A `messageId` form seeds the
 * queued input's acceptance, which the later `agent/inbox/spliced` insertion and
 * the turn that claims it inherit.
 */
export type TaskRunStart =
  | {
    readonly turn: number
    readonly acceptedAt: number
    /** Monotonic start captured before a pre-Agent wait; absent uses the call time. */
    readonly startedAt?: number | undefined
  }
  | {
    readonly messageId: string
    readonly acceptedAt: number
    /** Monotonic start captured before attachment admission; absent uses the call time. */
    readonly startedAt?: number | undefined
  }

/** One task run's durable timing plus its persisted Decision diagnostics. */
export interface TaskRunTiming {
  readonly taskRunId: string
  readonly turn?: number | undefined
  readonly acceptedAt: number
  readonly endedAt?: number | undefined
  readonly terminalState: TaskTerminalState
  readonly taskElapsedMs?: number | undefined
  readonly incomplete: boolean
  readonly decisionBlockingMs: {
    readonly task_start: number
    readonly agent_loop: number
  }
  readonly decisions: readonly DecisionTelemetryRecord[]
}

/**
 * Approximate context occupancy for a status display.
 *
 * The fields, when present, are deliberately NOT one atomic request
 * observation: each is a last-wins record of a different moment. Switching
 * models can therefore pair a fresh capacity with the previous route's
 * pressure until the next request reports usage. This is an intentional trade
 * — the value is a user-facing reference, not a billing or gating input. See
 * the token-meter README for the full rationale.
 */
export interface ContextPressureProjection {
  /**
   * Provider-reported prompt size of the most recent request: uncached input
   * plus cache reads and writes. Response output is excluded, so this does not
   * grow as the current turn streams. Absent until a provider reports usage.
   */
  pressureTokens?: number
  /**
   * What the NEXT request's prompt would cost: {@link pressureTokens} plus the
   * heuristic repricing of everything the surface gained or lost since that
   * sample. Only the delta is estimated, so the figure stays anchored to the
   * provider while still reacting the moment a compaction shadows a span —
   * which `pressureTokens` alone cannot do, since compaction reports no usage
   * of its own. Absent until a provider reports usage.
   */
  projectedTokens?: number
  /** Newest recorded route capacity; absent when no adapter advertised one. */
  contextWindow?: number
}

/**
 * Heuristic composition of the next request's context: what the prompt is
 * made of, not what it costs. All three figures use the meter's fixed
 * density estimate, so they will not sum to the provider-anchored
 * `projectedTokens`: the estimator systematically underprices CJK text and
 * JSON schemas, which is exactly the error the anchoring in
 * {@link ContextPressureProjection.projectedTokens} keeps out of the occupancy
 * figure. Present these as approximations of composition, never as a total.
 */
export interface ContextBreakdownProjection {
  /** Heuristic tokens of the last nonempty surviving system prompt in surface order; 0 when none exists. */
  systemTokens: number
  /** Heuristic tokens of the newest request envelope's tool schemas; 0 before any request. */
  toolsTokens: number
  /** Heuristic tokens of every other visible surface node, including superseded system prompts. */
  messageTokens: number
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Provider-reported usage accumulated across the complete durable log. */
    tokenUsage: TokenUsageProjection
    /** Provider/model attribution of settled attempts, excluding fork-inherited history. */
    modelUsageBySession: SessionProjectionSummaryExcluded<ModelUsageBySessionProjection>
    /** Durable turn timing with persisted Decision diagnostics. */
    taskTiming: SessionProjectionSummaryExcluded<readonly TaskRunTiming[]>
    /** Newest request pressure paired with the newest known route capacity. */
    contextPressure: SessionProjectionSummaryExcluded<ContextPressureProjection>
    /** Heuristic system/tools/message composition of the next request. */
    contextBreakdown: SessionProjectionSummaryExcluded<ContextBreakdownProjection>
  }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Whole-value task timing snapshot; safe to skip when a reader does not know it. */
    'task/telemetry': TaskRunTiming
    /** One Decision call's diagnostic settlement; safe to skip when unknown. */
    'decision/telemetry': DecisionTelemetryRecord
  }

  interface IgnorableSessionEventMap {
    'task/telemetry': true
    'decision/telemetry': true
  }
}
