/**
 * Pre-generation execution routing.
 *
 * The listener runs inside `agent/pre-step`, after the previous tool batch
 * settled and after tools and prompt assembly, before request admission. That is
 * the closest existing boundary that guarantees ordering: a `cheap` answer runs
 * the executor before the parent generates anything for this step, then hands
 * the settlement back as one additional claimed message. A `strong` answer
 * leaves the step exactly as the other listeners built it.
 *
 * No routing tool exists and the parent judges nothing. The trigger asks once
 * per step; it does not ask again at the tool-dispatch boundary, because the
 * two triggers are mutually exclusive at mount time.
 *
 * @module @deepseek-ai/dsh-decision-routing/pre-step
 */

import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createSettlementMessage } from './delegation.ts'
import type { DecisionRoutingService } from './service.ts'

/**
 * Register the pre-generation execution trigger.
 *
 * The default step messages are built first so the settlement follows the
 * runtime context this step would carry; the parent then sees the executor's
 * delivered work before it generates its own next response. A rejected step
 * stays rejected and never starts a child.
 * @param ctx - plugin context carrying the Agent Loop events.
 * @param service - mounted Decision routing service.
 */
export function registerPreStepExecution(ctx: Context, service: DecisionRoutingService): void {
  ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal, previewRequest }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject') return decision
    if (agent.session.header.origin === 'subagent') return decision
    const outcome = await service.routeGeneration({
      agent, messages, turn, step, signal,
      ...previewRequest === undefined ? {} : { requestPrefix: capabilities => previewRequest(decision, capabilities) },
    })
    if (outcome.status !== 'cheap') return decision
    // One settlement, one delivery: the loop appends these as this step's own
    // user messages before it dispatches the request.
    return { kind: 'enter', messages: [...decision.messages, createSettlementMessage(outcome.message)] }
  })
}
