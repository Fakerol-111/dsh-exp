/**
 * Test-only `agent/request` control: apply one output cap to every request
 * routed to a named model. Inert unless both environment variables are set.
 */

import type { Context } from '@deepseek-ai/cordis'
import { signalRequestRewritten } from './request-rewrite-signal.ts'

export const name = 'decision-routing-request-control'

/** Read a non-empty environment value. */
function env(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

export function apply(ctx: Context): void {
  const model = env('DECISION_ROUTING_REQUEST_MAX_TOKENS_MODEL')
  const maxTokens = Number(env('DECISION_ROUTING_REQUEST_MAX_TOKENS'))
  if (model === undefined || !Number.isFinite(maxTokens)) return
  ctx.on('agent/request', async (_payload, next) => {
    const config = await next()
    if (config.model !== model) return config
    signalRequestRewritten(model)
    return { ...config, maxTokens }
  })
}
