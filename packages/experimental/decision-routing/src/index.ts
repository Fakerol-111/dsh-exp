/**
 * Experimental Decision routing: asks the native Decision which reasoning
 * effort, allowed model, or execution label should run a piece of work.
 *
 * Task-start and Agent Loop routing change the parent's own selection. Host
 * execution routing is separate: the host asks before the parent's next request
 * (or, when configured, before one pending tool batch dispatches) and hands that
 * segment's work to a separate executor on a `cheap` answer. Both are disabled
 * by default and perform no call until an explicit native route, resource
 * budget, and (for either execution path) an allowlist are configured.
 *
 * @module @deepseek-ai/dsh-decision-routing
 */

import type { Context } from '@deepseek-ai/cordis'
import { registerAutoExecution } from './auto.ts'
import { registerClarificationTool } from './clarification.ts'
import { agentLoopEnabled, executionEnabled, Config as ConfigSchema, resolveConfig, type DecisionRoutingRuntimeConfig } from './config.ts'
import { createStepAdmissionHook, createStepFallbackHook, createStepModelHook } from './hook.ts'
import { registerPreStepExecution } from './pre-step.ts'
import { registerWorkIntentPrompt } from './prompt.ts'
import { DecisionRoutingService } from './service.ts'
import { registerSegmentTool } from './tool.ts'

/** Stable Cordis plugin name. */
export const name = 'decision-routing'

/** Services required before the plugin can resolve candidate capabilities. */
export const inject = ['llm']

/** Loader schema for this plugin's configuration. */
export const Config = ConfigSchema

/** Plugin configuration accepted from the Loader; editable switches arrive as live references. */
export type Config = DecisionRoutingRuntimeConfig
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
  if (resolved.clarification !== undefined) registerClarificationTool(ctx, resolved)
  ctx.on('agent/resolve-step-model', createStepModelHook(service))
  ctx.on('agent/step-model-admission', createStepAdmissionHook(service))
  ctx.on('agent/step-model-fallback', createStepFallbackHook(service))
  // The rule describes work the Agent Loop Decision judges, so it exists only
  // while that stage is enabled. Configuration rejects enabling it together
  // with host execution routing.
  if (agentLoopEnabled(resolved)) registerWorkIntentPrompt(ctx)
  if (executionEnabled(resolved)) {
    // The automatic trigger owns the routing decision, so the parent's own
    // delegation tool is not mounted: one piece of work cannot be routed twice.
    // Exactly one boundary is mounted: the pre-generation step by default, or
    // the legacy tool-dispatch boundary when the configuration selects it.
    if (resolved.execution?.trigger === 'tool_batch') {
      registerAutoExecution(ctx, service)
    } else {
      registerPreStepExecution(ctx, service)
    }
  } else if (resolved.delegation?.mode === 'apply') {
    // The explicit segment tool is the only path that can route work the parent
    // has not started; it is the parent's own call, not a host trigger.
    registerSegmentTool(ctx, service)
  }
}
