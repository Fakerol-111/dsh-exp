/**
 * Conversation telemetry resource: one address per root conversation, served
 * by the Session Remote's telemetry stream.
 *
 * A component reads the current conversation's value through the shared
 * `useResource` hook. Switching conversations changes the address, which
 * releases the old stream and drops any late frame, so an older conversation
 * can never overwrite the current view.
 *
 * @module @deepseek-ai/dsh-client-ui-conversation/usage/telemetry
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client'
import type { SessionConversationTelemetryValue } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
// Type-only: declares the `remote.session` namespace on the Client Context.
import type {} from '@deepseek-ai/dsh-api-remotes/client'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface ResourceProtocolMap {
    /**
     * One conversation root's usage rows, task runs, and Decision records.
     *
     * The key is also the `dsh-resource://` host, which the registry reads
     * lower-cased; it must spell the address segment exactly.
     */
    'conversation-telemetry': SessionConversationTelemetryValue
  }
}

/** `dsh-resource://` scheme segment naming this provider's addresses. */
const PROTOCOL = 'conversation-telemetry'

/**
 * Encode one root conversation's telemetry address.
 * @param sessionId - conversation root Session.
 * @returns the resource address shown for that conversation.
 */
export function conversationTelemetryAddress(sessionId: SessionId): string {
  return `dsh-resource://${PROTOCOL}/${encodeURIComponent(sessionId)}`
}

/**
 * Read the Session identity from a telemetry address.
 * @param address - caller-supplied resource URL.
 * @returns the decoded Session identity, or undefined for another protocol or a malformed path.
 */
export function parseConversationTelemetryAddress(address: string): SessionId | undefined {
  const match = new RegExp(`^dsh-resource://${PROTOCOL}/([^/?#]+)$`).exec(address)
  if (match === null) return undefined
  try {
    const sessionId = decodeURIComponent(match[1] as string)
    return sessionId === '' ? undefined : sessionId as SessionId
  } catch (_error: unknown) {
    return undefined
  }
}

/**
 * Bind the telemetry provider to the generated Session Remote stream.
 * @param remote - generated Session Remote namespace.
 * @returns a provider that publishes each replacement snapshot as one frame.
 */
export function conversationTelemetryResourceProvider(
  remote: Pick<Context['remote']['session'], 'observeConversationTelemetry'>,
): ResourceProvider<'conversation-telemetry'> {
  return {
    protocol: PROTOCOL,
    async *open(address, { signal }): AsyncIterable<RemoteResult<SessionConversationTelemetryValue>> {
      const aborted = (): boolean => signal.aborted
      if (aborted()) return
      const sessionId = parseConversationTelemetryAddress(address)
      if (sessionId === undefined) {
        yield {
          ok: false,
          error: new RemoteError('gateway/bad-request', 'Invalid conversation telemetry address.', {}),
        }
        return
      }
      try {
        for await (const frame of remote.observeConversationTelemetry({ sessionId }, signal)) {
          if (aborted()) return
          yield { ok: true, value: frame.value }
        }
      } catch (error: unknown) {
        if (!aborted()) {
          yield {
            ok: false,
            error: remoteErrorOf(error)
              ?? new RemoteError('gateway/internal', error instanceof Error ? error.message : String(error), {}),
          }
        }
      }
    },
  }
}
