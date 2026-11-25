/**
 * Conversation-scoped usage, task timing, and Decision diagnostics for the Web
 * client.
 *
 * Every query is bound to one root conversation Session. Delegated subagent
 * children join their root; ordinary forks stay independent, and a Session
 * reads only its own usage projection, so an inherited fork prefix is not
 * billed twice. The subscription publishes complete replacement snapshots and
 * coalesces bursts into one read at a time.
 *
 * @module @deepseek-ai/dsh-session-controller/telemetry
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-token-meter'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { ApiSessionAgentController } from './agent.ts'
import { ListenerBuffer } from './history/listener.ts'
import type {
  SessionConversationTelemetryFrame,
  SessionConversationTelemetryRequest,
  SessionConversationTelemetryValue,
} from './types.ts'

/** Events that can move a displayed usage row, task run, or Decision record. */
const REFRESH_EVENTS = new Set([
  'agent/inbox/spliced',
  'assistant/message',
  'decision/telemetry',
  'model/selection',
  'request/header',
  'task/telemetry',
  'turn/end',
  'turn/start',
])

/** Owns conversation-scoped telemetry reads and their live subscription. */
export class ConversationTelemetryController {
  /**
   * @param ctx - Host context carrying Session lookups, access policy, and the optional meter.
   * @param agents - Agent resolver used to activate a conversation that is not live yet.
   */
  constructor(
    private readonly ctx: Context,
    private readonly agents: ApiSessionAgentController,
  ) {}

  /**
   * Read one conversation's current usage, task runs, and Decisions.
   * @param request - root conversation Session.
   * @param signal - cancellation of the read, including delegated child discovery.
   * @returns the root's usage rows, timing runs, and Decision records.
   */
  async read(
    request: SessionConversationTelemetryRequest,
    signal: AbortSignal,
  ): Promise<SessionConversationTelemetryValue> {
    signal.throwIfAborted()
    return await this.snapshot(await this.requireSession(request.sessionId), signal)
  }

  /**
   * Follow one conversation's telemetry. Each frame replaces the prior value;
   * switching the consumer's address aborts this stream, so a late result can
   * never overwrite a newer conversation's view.
   * @param request - root conversation Session.
   * @param signal - subscription cancellation.
   * @returns one opening snapshot followed by replacement snapshots.
   */
  async *observe(
    request: SessionConversationTelemetryRequest,
    signal: AbortSignal,
  ): AsyncIterable<SessionConversationTelemetryFrame> {
    const root = await this.requireSession(request.sessionId)
    signal.throwIfAborted()
    const aborted = (): boolean => signal.aborted
    using buffer = new ListenerBuffer<SessionConversationTelemetryFrame>(this.ctx, signal)
    const input = buffer.createInput<SessionConversationTelemetryFrame>(frame => [frame])
    let computing = false
    let dirty = false
    const dirtyNow = (): boolean => dirty
    const refresh = async (): Promise<void> => {
      if (aborted()) return
      if (computing) {
        dirty = true
        return
      }
      computing = true
      try {
        do {
          dirty = false
          const value = await this.snapshot(root, signal)
          if (aborted()) return
          input.append({ type: 'snapshot', value })
        } while (dirtyNow() && !aborted())
      } catch (error: unknown) {
        // A transient read failure keeps the last snapshot; a consumer sees the
        // failure only when the opening read itself cannot complete.
        if (!aborted()) {
          this.ctx.logger.warn(
            `session-controller: conversation telemetry refresh failed: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      } finally {
        computing = false
      }
    }
    buffer.own(this.ctx.on('session/event', (session, event: SessionEvent) => {
      if (aborted() || !REFRESH_EVENTS.has(event.type)) return
      if (!this.inConversation(session, root)) return
      void refresh()
    }, { global: true }))
    // The opening read owns the same single-flight slot, so an event captured
    // while it runs marks one later replacement instead of racing it.
    computing = true
    let opening: SessionConversationTelemetryValue
    try {
      opening = await this.snapshot(root, signal)
    } finally {
      computing = false
    }
    if (aborted()) return
    // Opening data precedes every replacement captured while it was computed.
    input.prepend({ type: 'snapshot', value: opening })
    if (dirtyNow()) void refresh()
    yield* buffer.items()
  }

  /** Resolve the root Session, activating an open conversation that is still cold. */
  private async requireSession(sessionId: SessionId): Promise<Session> {
    if (!this.ctx.remoteAccess.allows({ kind: 'session', id: sessionId })) {
      throw new RemoteError('session/not-found', `session "${sessionId}" not found`, { sessionId })
    }
    const live = this.ctx.sessions.get(sessionId)
    if (live !== undefined) return live
    const resolved = await this.agents.resolveAgent(sessionId)
    if ('error' in resolved) throw resolved.error
    return resolved.agent.session
  }

  /** Read one live root's complete telemetry snapshot. */
  private async snapshot(root: Session, signal: AbortSignal): Promise<SessionConversationTelemetryValue> {
    const meter = this.ctx.get('tokenMeter')
    if (meter === undefined) {
      throw new RemoteError('gateway/internal', 'conversation usage is unavailable: this deployment mounts no token meter', {})
    }
    const usage = await meter.conversationUsage(root, signal)
    signal.throwIfAborted()
    return {
      sessionId: root.id,
      asOfSeq: root.seq,
      usage,
      taskRuns: meter.taskRuns(root),
      decisions: meter.decisionTelemetry(root),
    }
  }

  /**
   * Whether one Session's events belong to this conversation root: the root
   * itself or a live subagent descendant. An ordinary fork is independent.
   */
  private inConversation(session: Session, root: Session): boolean {
    if (session.id === root.id) return true
    if (session.header.origin !== 'subagent') return false
    const seen = new Set<SessionId>()
    let current: Session | undefined = session
    while (current !== undefined) {
      if (current.id === root.id) return true
      if (seen.has(current.id)) return false
      seen.add(current.id)
      const parentId = current.header.parentSession
      if (parentId === undefined) return false
      current = this.ctx.sessions.get(parentId)
    }
    return false
  }
}
