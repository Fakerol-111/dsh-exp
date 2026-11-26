/**
 * Host reads behind the usage tab: the Session list and each root Session's
 * conversation telemetry, reduced by `usage-model`. The tab receives these
 * callbacks through its inject face, so the component never reaches for `ctx`.
 *
 * @module @deepseek-ai/dsh-client-ui-decision-routing/usage-source
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionConversationTelemetryValue } from '@deepseek-ai/dsh-api-session-controller/types'
import { buildDashboard, type UsageDashboard } from './usage-model.ts'

/** Sessions the tab offers, newest first. */
export const USAGE_SESSION_LIMIT = 25

/** One selectable root Session. */
export interface UsageSessionOption {
  readonly sessionId: string
  readonly updatedAt: number
}

/** One aggregate plus the Roots that could not be read. */
export interface UsageLoad {
  readonly dashboard: UsageDashboard
  /** Sessions whose stored log could not be read; one unreadable Session must not hide the rest. */
  readonly skipped: number
}

/** Callbacks the usage tab receives from the plugin's apply closure. */
export interface DecisionUsageInjected {
  /** Root Sessions known to the Host, newest first. */
  readonly listSessions: () => Promise<readonly UsageSessionOption[]>
  /** Read and reduce the telemetry of the given roots. */
  readonly loadDashboard: (
    sessionIds: readonly string[],
    signal: AbortSignal,
    onProgress: (done: number, total: number) => void,
  ) => Promise<UsageLoad>
}

/** Read a Remote answer or raise its failure as the viewer's message. */
function unwrap<T>(
  result: { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: { readonly message: string } },
): T {
  if (result.ok) return result.value
  throw new Error(result.error.message)
}

/**
 * Build the usage tab's inject face over the Session Remote.
 * @param ctx - the plugin's browser context.
 * @returns the list and telemetry callbacks the tab renders from.
 */
export function createUsageSource(ctx: Context): DecisionUsageInjected {
  return {
    listSessions: async () => {
      const listed = unwrap(await ctx.remote.session.list({}))
      return listed.items
        .filter(item => item.parentSessionId === undefined)
        .slice(0, USAGE_SESSION_LIMIT)
        .map(item => ({ sessionId: String(item.sessionId), updatedAt: item.updatedAt }))
    },
    loadDashboard: async (sessionIds, signal, onProgress) => {
      const values: SessionConversationTelemetryValue[] = []
      let skipped = 0
      for (const [index, sessionId] of sessionIds.entries()) {
        signal.throwIfAborted()
        try {
          const value = unwrap(await ctx.remote.session.conversationTelemetry(
            { sessionId: sessionId as SessionConversationTelemetryValue['sessionId'] },
            signal,
          ))
          values.push(value)
        } catch (error: unknown) {
          // A corrupt or removed log must not hide every other Session's usage.
          if (signal.aborted) throw error
          skipped += 1
        }
        onProgress(index + 1, sessionIds.length)
      }
      return { dashboard: buildDashboard(values), skipped }
    },
  }
}
