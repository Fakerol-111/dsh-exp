/**
 * Host-triggered execution routing at the tool-dispatch boundary.
 *
 * The listener runs inside `tools/pre-execute`, after the parent's `tool/call`
 * is durable and before any tool body would run. It exposes no routing tool,
 * asks the parent to judge nothing, and never replays a parent call: a `cheap`
 * outcome denies every call of the judged batch with the host settlement, so the
 * parent resumes in the same Agent and Session and re-reads the paths the
 * executor changed.
 *
 * The trigger decides when a judgment is possible, never whether the work suits
 * a cheaper executor: every direct call of a parent Agent belongs to a batch,
 * and each batch is judged once at its first dispatch boundary.
 *
 * @module @deepseek-ai/dsh-decision-routing/auto
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import type { PendingBatchRequest, PendingCallRequest } from './execution.ts'
import type { DecisionRoutingService } from './service.ts'

/** Tool result error identity carried by a host handoff denial. */
const HANDOFF_INFO = { name: 'DecisionExecutionHandoff', code: 'HOST_EXECUTION_HANDOFF' } as const

/**
 * Facts that keep one call outside the host trigger. Both are execution
 * topology, not the task: a nested dispatch belongs to another executor's
 * segment, and a delegated child Session must not route recursively.
 */
export interface AutoTriggerFacts {
  /** Whether the call is a nested dispatch owned by another executor. */
  readonly nested: boolean
  /** The calling Session's recorded origin. */
  readonly origin: 'subagent' | undefined
}

/**
 * Decide whether the host may judge one pending call. Only dispatch topology
 * suppresses the judgment; the tool name, the call arguments, the available
 * text, and the task content never do.
 * @param facts - the call's dispatch topology.
 * @returns the suppression reason, or undefined when the host judges the batch.
 */
export function autoTriggerSkip(facts: AutoTriggerFacts): string | undefined {
  if (facts.nested) return 'nested_dispatch'
  if (facts.origin === 'subagent') return 'subagent_session'
  return undefined
}

/**
 * Register the automatic execution trigger.
 *
 * The first `tools/pre-execute` of one parent model response opens the batch
 * judgment; every other call of the same response waits for that same judgment,
 * so no tool body starts before the Decision has answered. A `cheap` outcome
 * denies the whole batch, and a `strong` or failed judgment lets every call run.
 * @param ctx - plugin context carrying the tools registry.
 * @param service - mounted Decision routing service.
 */
export function registerAutoExecution(ctx: Context, service: DecisionRoutingService): void {
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const agent = exec.agent
    if (agent === undefined) return next()
    const session = agent.session
    const skip = autoTriggerSkip({ nested: exec.parent !== undefined, origin: session.header.origin })
    if (skip !== undefined) return next()
    const signals = service.signalsOf(session)
    const outcome = await service.routeExecution({
      agent,
      batch: pendingBatchFor(session, exec.callId, exec.name, exec.arguments),
      callId: exec.callId,
      turn: signals.turn,
      step: signals.step,
      signal: exec.signal,
    })
    if (outcome.status !== 'cheap') return next()
    return { kind: 'deny', reason: outcome.message, info: HANDOFF_INFO }
  })
}

/**
 * Read the pending calls the parent model response declared together with this
 * call. The batch is the unit the Decision judges and the unit a `cheap` answer
 * suspends.
 * @param session - Session whose derived messages are read.
 * @param callId - call identity the dispatch boundary is preparing.
 * @param tool - registered tool name of that call.
 * @param args - the call's current parsed arguments.
 * @returns every call of the producing response, or just this call when the host cannot place it.
 */
export function pendingBatchFor(
  session: Session,
  callId: string,
  tool: string,
  args: unknown,
): PendingBatchRequest {
  for (const message of [...session.deriveMessages()].reverse()) {
    if (message.role !== 'assistant') continue
    if (!message.content.some(block => block.type === 'tool-call' && block.id === callId)) continue
    const calls = new Map<string, PendingCallRequest>()
    for (const block of message.content) {
      if (block.type !== 'tool-call') continue
      calls.set(block.id, {
        callId: block.id,
        tool: block.name,
        arguments: block.id === callId ? args : parseArguments(block.arguments),
      })
    }
    return { calls: [...calls.values()], complete: true }
  }
  return { calls: [{ callId, tool, arguments: args }], complete: false }
}

/** Parse one model tool-call argument string, preserving malformed input as text. */
function parseArguments(raw: string): unknown {
  try {
    return raw ? JSON.parse(raw) : {}
  } catch {
    // Malformed model input stays as text so the state can still name the call.
    return raw
  }
}
