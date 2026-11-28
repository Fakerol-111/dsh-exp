/**
 * Host-triggered execution routing at the tool-dispatch boundary.
 *
 * The listener runs inside `tools/pre-execute`, after the parent's `tool/call`
 * is durable and before any tool body would run. It exposes no routing tool,
 * asks the parent to judge nothing, and never replays a parent call: a `cheap`
 * outcome denies the call with the host settlement, so the parent resumes in the
 * same Agent and Session and re-reads the paths the executor changed.
 *
 * @module @deepseek-ai/dsh-decision-routing/auto
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { PreToolDecision } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-tools'
import { isMutatingTool } from './signals.ts'
import type { DecisionRoutingService } from './service.ts'

/**
 * Tool names whose already-started call in the same batch could write the
 * workspace. Shell tools are included because their side effects cannot be
 * classified, and the host must never run the executor while a sibling writer
 * is live.
 */
const BATCH_WRITER_TOOLS = new Set([
  'bash',
  'pwsh',
  'shell',
  'sh',
  'run_code',
  'edit',
  'write',
  'multi_edit',
  'apply_patch',
  'str_replace_editor',
])

/** Tool result error identity carried by a host handoff denial. */
const HANDOFF_INFO = { name: 'DecisionExecutionHandoff', code: 'HOST_EXECUTION_HANDOFF' } as const

/** Facts the host weighs before it may ask for one pending call. */
export interface AutoTriggerFacts {
  /** Whether the call is a nested dispatch owned by another executor. */
  readonly nested: boolean
  /** The calling Session's recorded origin. */
  readonly origin: 'subagent' | undefined
  /** Registered tool name. */
  readonly tool: string
  /** Parsed call arguments. */
  readonly arguments: unknown
  /** Reads the tool names the assistant message declared before this call, or undefined when it cannot place it. */
  readonly earlier: () => readonly string[] | undefined
}

/**
 * Decide whether the host may ask for one pending call. The rules bound when a
 * judgment is worth submitting; they never choose an executor and never judge
 * whether the work suits a cheap one.
 * @param facts - the calling Session, the pending call, and its batch order.
 * @returns the suppression reason, or undefined when the host may ask.
 */
export function autoTriggerSkip(facts: AutoTriggerFacts): string | undefined {
  if (facts.nested) return 'nested_dispatch'
  if (facts.origin === 'subagent') return 'subagent_session'
  if (!isMutatingTool(facts.tool)) return 'not_a_writer'
  if (facts.tool === 'str_replace_editor' && isViewCall(facts.arguments)) return 'editor_view'
  const earlier = facts.earlier()
  if (earlier === undefined) return 'call_not_visible'
  if (earlier.some(name => BATCH_WRITER_TOOLS.has(name))) return 'earlier_writer'
  return undefined
}

/**
 * Register the automatic execution trigger.
 *
 * A call is a candidate when it can write the workspace, belongs to a parent
 * Session, is a model-direct root call, is visible in the assistant message that
 * produced it, and no earlier call in the same batch could have written already.
 * Those rules decide when the host may ask; they never choose an executor.
 * @param ctx - plugin context carrying the tools registry.
 * @param service - mounted Decision routing service.
 */
export function registerAutoExecution(ctx: Context, service: DecisionRoutingService): void {
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const agent = exec.agent
    if (agent === undefined) return next()
    const session = agent.session
    const skip = autoTriggerSkip({
      nested: exec.parent !== undefined,
      origin: session.header.origin,
      tool: exec.name,
      arguments: exec.arguments,
      earlier: () => earlierCallNames(session, exec.callId),
    })
    if (skip !== undefined) return next()
    const signals = service.signalsOf(session)
    const outcome = await service.routeExecution({
      agent,
      tool: exec.name,
      arguments: exec.arguments,
      turn: signals.turn,
      step: signals.step,
      signal: exec.signal,
    })
    if (outcome.status !== 'cheap') return next()
    return { kind: 'deny', reason: outcome.message, info: HANDOFF_INFO }
  })
}

/**
 * Whether one `str_replace_editor` call only views a file.
 * @param args - parsed call arguments.
 * @returns whether the call declares the `view` subcommand.
 */
function isViewCall(args: unknown): boolean {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    && (args as Record<string, unknown>)['command'] === 'view'
}

/**
 * Read the tool names the same assistant message declared before this call.
 * The latest assistant message is the model output that produced the batch, so
 * an earlier writer in it may already be dispatching under a parallel limit.
 * @param session - Session whose derived messages are read.
 * @param callId - call identity to locate.
 * @returns the preceding tool names in model order, or undefined when the call is not visible.
 */
function earlierCallNames(session: Session, callId: string): readonly string[] | undefined {
  const assistant = [...session.deriveMessages()].reverse().find(message => message.role === 'assistant')
  if (assistant === undefined) return undefined
  const index = assistant.content.findIndex(block => block.type === 'tool-call' && block.id === callId)
  if (index < 0) return undefined
  return assistant.content.slice(0, index).flatMap(block => block.type === 'tool-call' ? [block.name] : [])
}
