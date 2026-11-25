/**
 * Experimental Decision routing: calls Alibaba `decision-model-preview` before
 * the first task request and before each later Agent Loop step fixes its model
 * selection.
 *
 * The plugin is a function plugin; it creates the `decisionRouting` service in
 * `apply`. Routing is disabled by default and performs no call until an
 * explicit native route, candidate allowlist, deadline, and state budget are
 * configured.
 *
 * @module @deepseek-ai/dsh-decision-routing
 */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import { agentLoopEnabled, Config as ConfigSchema, resolveConfig, type DecisionRoutingConfig } from './config.ts'
import { createStepAdmissionHook, createStepFallbackHook, createStepModelHook } from './hook.ts'
import { registerWorkIntentPrompt } from './prompt.ts'
import { DecisionRoutingService } from './service.ts'

/** Stable Cordis plugin name. */
export const name = 'decision-routing'

/** Services required before the plugin can resolve candidate capabilities. */
export const inject = ['llm']

/** Loader schema for this plugin's configuration. */
export const Config: z<DecisionRoutingConfig> = ConfigSchema

/** Plugin configuration accepted from the Loader. */
export type Config = DecisionRoutingConfig
export { DecisionRoutingService } from './service.ts'
export type * from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Task-start Decision routing service mounted by this plugin. */
    decisionRouting: DecisionRoutingService
  }
}

/**
 * Mount the Decision routing service and its Agent Loop selection hook.
 * @param ctx - context carrying the LLM capability service.
 * @param config - untrusted Loader configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config)
  const service = new DecisionRoutingService(ctx, resolved)
  ctx.on('agent/resolve-step-model', createStepModelHook(service))
  ctx.on('agent/step-model-admission', createStepAdmissionHook(service))
  ctx.on('agent/step-model-fallback', createStepFallbackHook(service))
  // The rule describes work the Agent Loop Decision judges, so it exists only
  // while that stage is enabled.
  if (agentLoopEnabled(resolved)) registerWorkIntentPrompt(ctx)
}
