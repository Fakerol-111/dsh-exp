/**
 * Browser-safe conversation-aggregation vocabulary.
 *
 * These value types contain no Session class, so the `/client` entry can
 * publish them without pulling Host service declarations into a browser face.
 *
 * @module @deepseek-ai/dsh-token-meter/conversation-usage-types
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {
  ModelUsageBySessionProjection,
  ModelUsageCoverage,
} from './projection.ts'

/** One scope's model totals. Optional buckets are absent only when a participating attempt missed them. */
export interface ConversationUsageTotals {
  readonly uncachedInputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number | undefined
  readonly cacheWriteTokens?: number | undefined
  readonly totalTokens?: number | undefined
  readonly reasoningTokens?: number | undefined
  readonly attempts: number
  readonly usageReports: number
  readonly missingUsage: number
  readonly coverage: ModelUsageCoverage
}

/** One model row split into the root and its delegated descendants. */
export interface ConversationModelUsage extends ConversationUsageTotals {
  readonly provider: string
  readonly model: string
  readonly root: ConversationUsageTotals
  readonly delegated: ConversationUsageTotals
}

/** One local child's own usage, or an explicitly uncovered external child. */
export type ConversationUsageChild =
  | {
    readonly sessionId: SessionId
    readonly depth: number
    readonly mode: 'local'
    readonly usage: ModelUsageBySessionProjection
  }
  | {
    readonly sessionId: SessionId
    readonly depth: number
    readonly mode: 'external'
    readonly usage: 'uncovered'
  }
  | {
    readonly sessionId: SessionId
    readonly depth: number
    readonly mode: 'unavailable'
    readonly usage: 'unavailable'
  }

/** Aggregated usage for one conversation root. */
export interface ConversationUsage {
  readonly rootSessionId: SessionId
  readonly models: readonly ConversationModelUsage[]
  readonly unattributed: {
    readonly root: ModelUsageBySessionProjection['unattributed']
    readonly delegated: ModelUsageBySessionProjection['unattributed']
  }
  readonly children: readonly ConversationUsageChild[]
  readonly externalUncovered: number
  readonly unavailableChildren: number
  /** Whether persisted descendant discovery ran; `unavailable` means some children may be missing. */
  readonly persistedDiscovery: 'complete' | 'unavailable'
}
