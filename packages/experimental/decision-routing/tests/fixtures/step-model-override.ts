/**
 * Test-only later waterfall resolver: it returns one effort for a step without
 * recording a `model/selection`, so the Decision plugin receives a selection
 * that differs from the Agent's current value. Inert unless its environment
 * variable is set.
 */

import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'

export const name = 'decision-routing-step-model-override'

/** Replace the step selection's effort after every earlier resolver ran. */
export function apply(ctx: Context): void {
  const effort = process.env['DECISION_ROUTING_OVERRIDE_EFFORT']
  if (effort === undefined || effort === '') return
  ctx.on('agent/resolve-step-model', async (_payload, next) => {
    const selection = await next()
    return { ...selection, reasoningEffort: brandString<ReasoningEffortId>(effort) }
  })
}
