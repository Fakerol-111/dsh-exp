/**
 * Aggregation behind the Plugins page usage tab.
 *
 * The tab reads the Session Remote's conversation telemetry once per Session
 * and reduces it here, so every number it shows comes from a durable record:
 * Decision calls carry their provider, model, reported usage and blocking, and
 * model rows carry the tokens the provider actually reported.
 *
 * @module @deepseek-ai/dsh-client-ui-decision-routing/usage-model
 */

import type { SessionConversationTelemetryValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { ConversationModelUsage, DecisionTelemetryRecord } from '@deepseek-ai/dsh-token-meter/client'

/** Decision outcomes the telemetry distinguishes. */
export type DecisionOutcome = DecisionTelemetryRecord['outcome']

/** Which stage asked the Decision service. */
export type DecisionStage = DecisionTelemetryRecord['stage']

/** Calls, tokens, and blocking for one Decision route (provider/model). */
export interface DecisionModelRow {
  readonly provider: string
  readonly model: string
  readonly calls: number
  /** Calls whose native response reported usage. */
  readonly reported: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly blockingMsTotal: number
  readonly blockingMsMax: number
}

/** The Decision service's own consumption across the selected Sessions. */
export interface DecisionStats {
  readonly calls: number
  readonly reported: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly blockingMsTotal: number
  readonly blockingMsMax: number
  readonly outcomes: Readonly<Record<DecisionOutcome, number>>
  readonly stages: Readonly<Record<DecisionStage, number>>
  readonly models: readonly DecisionModelRow[]
}

/** One provider/model line of the execution ledger. */
export interface ModelUsageRow {
  readonly provider: string
  readonly model: string
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly totalTokens: number
  readonly attempts: number
  /** Share of the ledger's total tokens, 0 through 1. */
  readonly share: number
}

/** Task timing summed over the selected Sessions. */
export interface TimingStats {
  readonly runs: number
  readonly elapsedMs: number
  readonly blockingMs: number
}

/** Everything the usage tab renders. */
export interface UsageDashboard {
  /** Sessions whose telemetry contributed; subagent children are folded into their root. */
  readonly sessions: number
  readonly decision: DecisionStats
  readonly models: readonly ModelUsageRow[]
  readonly totalTokens: number
  readonly timing: TimingStats
}

const EMPTY_OUTCOMES: Record<DecisionOutcome, number> = {
  applied: 0, shadow: 0, abstained: 0, unavailable: 0,
}

/**
 * Report the tokens one Decision response accounted for.
 * @param record - one persisted Decision record.
 * @returns the reported total, or 0 when the native call reported none.
 */
export function decisionTokens(record: DecisionTelemetryRecord): number {
  const usage = record.usage
  if (usage === undefined) return 0
  return usage.totalTokens
    ?? usage.inputTokens + (usage.outputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
      + (usage.cacheWriteTokens ?? 0)
}

/**
 * Report the tokens one model row accounted for.
 * @param row - one provider/model row of a conversation.
 * @returns the countable total, preferring the provider's own total.
 */
export function modelTokens(row: ConversationModelUsage): number {
  return row.totalTokens
    ?? row.uncachedInputTokens + row.outputTokens + (row.cacheReadTokens ?? 0) + (row.cacheWriteTokens ?? 0)
}

/** Accumulate one Decision record into the per-route map. */
function addDecision(
  routes: Map<string, { provider: string; model: string } & Omit<DecisionModelRow, 'provider' | 'model'>>,
  record: DecisionTelemetryRecord,
): void {
  const key = `${record.provider}/${record.model}`
  const existing = routes.get(key) ?? {
    provider: record.provider,
    model: record.model,
    calls: 0,
    reported: 0,
    inputTokens: 0,
    outputTokens: 0,
    blockingMsTotal: 0,
    blockingMsMax: 0,
  }
  const usage = record.usage
  routes.set(key, {
    ...existing,
    calls: existing.calls + 1,
    reported: existing.reported + (usage === undefined ? 0 : 1),
    inputTokens: existing.inputTokens + (usage?.inputTokens ?? 0),
    outputTokens: existing.outputTokens + (usage?.outputTokens ?? 0),
    blockingMsTotal: existing.blockingMsTotal + record.blockingMs,
    blockingMsMax: Math.max(existing.blockingMsMax, record.blockingMs),
  })
}

/**
 * Reduce the telemetry of one or more conversation roots into the tab's view model.
 * @param values - conversation telemetry values, one per root Session.
 * @returns Decision consumption, the model ledger, and task timing totals.
 */
export function buildDashboard(values: readonly SessionConversationTelemetryValue[]): UsageDashboard {
  const routes = new Map<string, { provider: string; model: string } & Omit<DecisionModelRow, 'provider' | 'model'>>()
  const models = new Map<string, Omit<ModelUsageRow, 'share'>>()
  const outcomes: Record<DecisionOutcome, number> = { ...EMPTY_OUTCOMES }
  const stages: Record<DecisionStage, number> = { task_start: 0, agent_loop: 0 }
  let calls = 0
  let reported = 0
  let inputTokens = 0
  let outputTokens = 0
  let blockingMsTotal = 0
  let blockingMsMax = 0
  let runs = 0
  let elapsedMs = 0
  let blockingMs = 0

  for (const value of values) {
    for (const record of value.decisions) {
      calls += 1
      if (record.usage !== undefined) reported += 1
      inputTokens += record.usage?.inputTokens ?? 0
      outputTokens += record.usage?.outputTokens ?? 0
      blockingMsTotal += record.blockingMs
      blockingMsMax = Math.max(blockingMsMax, record.blockingMs)
      outcomes[record.outcome] += 1
      stages[record.stage] += 1
      addDecision(routes, record)
    }
    for (const row of value.usage.models) {
      const key = `${row.provider}/${row.model}`
      const existing = models.get(key) ?? {
        provider: row.provider,
        model: row.model,
        uncachedInputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        attempts: 0,
      }
      models.set(key, {
        ...existing,
        uncachedInputTokens: existing.uncachedInputTokens + row.uncachedInputTokens,
        outputTokens: existing.outputTokens + row.outputTokens,
        cacheReadTokens: existing.cacheReadTokens + (row.cacheReadTokens ?? 0),
        cacheWriteTokens: existing.cacheWriteTokens + (row.cacheWriteTokens ?? 0),
        totalTokens: existing.totalTokens + modelTokens(row),
        attempts: existing.attempts + row.attempts,
      })
    }
    for (const run of value.taskRuns) {
      runs += 1
      elapsedMs += run.taskElapsedMs ?? 0
      blockingMs += run.decisionBlockingMs.task_start + run.decisionBlockingMs.agent_loop
    }
  }

  const totalTokens = [...models.values()].reduce((sum, row) => sum + row.totalTokens, 0)
  return {
    sessions: values.length,
    decision: {
      calls, reported, inputTokens, outputTokens, blockingMsTotal, blockingMsMax, outcomes, stages,
      models: [...routes.values()]
        .map(row => ({ ...row }))
        .sort((left, right) => right.calls - left.calls || left.model.localeCompare(right.model)),
    },
    models: [...models.values()]
      .map(row => ({ ...row, share: totalTokens === 0 ? 0 : row.totalTokens / totalTokens }))
      .sort((left, right) => right.totalTokens - left.totalTokens || left.model.localeCompare(right.model)),
    totalTokens,
    timing: {
      runs,
      elapsedMs,
      blockingMs,
    },
  }
}
