/**
 * Internal Agent Loop selection hook: adapts the public
 * `agent/resolve-step-model` waterfall to one mounted routing service.
 *
 * This module is not part of the plugin entry point because a function plugin
 * entry exports only `name`, `inject`, `Config`, and `apply`. Same-package
 * tests import this module directly.
 *
 * @module @deepseek-ai/dsh-decision-routing/hook
 */

import type { ModelSelection, StepAdmissionLease } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-session'
import type { DecisionRoutingService } from './service.ts'
import type { DecisionAgentLoopInput } from './types.ts'

/** The step-model hook's payload fields; the Agent surface the service reads. */
export interface StepModelHookPayload {
  /** Agent proposing the step. */
  readonly agent: DecisionAgentLoopInput['agent']
  /** Messages claimed for this step. */
  readonly messages: readonly UserMessage[]
  /** Turn that will own the step. */
  readonly turn: number
  /** Proposed step. */
  readonly step: number
  /** Turn cancellation signal. */
  readonly signal: AbortSignal
}

/** The admission hook's payload fields; a changed route's preparation facts. */
export interface StepAdmissionHookPayload extends StepModelHookPayload {
  /** Selection the step adopted for the changed route. */
  readonly modelSelection: DecisionAgentLoopInput['selection']
  /** Baseline selection captured before `agent/resolve-step-model`. */
  readonly baseline: DecisionAgentLoopInput['selection']
}

/** The fallback hook's payload fields; the Agent surface the service reads. */
export interface StepModelFallbackPayload extends StepModelHookPayload {
  /** Selection whose actual request preparation failed. */
  readonly modelSelection: DecisionAgentLoopInput['selection']
  /** Baseline selection captured before `agent/resolve-step-model`. */
  readonly baseline: DecisionAgentLoopInput['selection']
  /** Why the adopted selection cannot prepare its request. */
  readonly reason: 'prepare_failed' | 'prepare_timeout'
}

/**
 * Build the Agent Loop selection hook for one mounted service.
 * @param service - mounted Decision routing service.
 * @returns the `agent/resolve-step-model` listener.
 */
export function createStepModelHook(
  service: DecisionRoutingService,
): (payload: StepModelHookPayload, next: () => Promise<Readonly<ModelSelection>>) => Promise<Readonly<ModelSelection>> {
  return async (payload, next) => {
    const selection = await next()
    const outcome = await service.resolveAgentLoopStep({ ...payload, selection })
    return outcome.selection
  }
}

/**
 * Build the admission-budget hook for one mounted service. The service hands
 * over the retained Decision deadline so the changed route's final config and
 * `prepareCall()` share the same budget, and revalidates a manual reselect
 * after preparation.
 * @param service - mounted Decision routing service.
 * @returns the `agent/step-model-admission` listener.
 */
export function createStepAdmissionHook(
  service: DecisionRoutingService,
): (
  payload: StepAdmissionHookPayload,
  next: () => Promise<StepAdmissionLease>,
) => Promise<StepAdmissionLease> {
  return async (payload, next) => service.claimAdmissionBudget(payload) ?? await next()
}

/**
 * Build the target-preparation fallback hook for one mounted service. The
 * service reverts only a switch this same Decision adopted; every other
 * failure is left to the loop's terminal path.
 * @param service - mounted Decision routing service.
 * @returns the `agent/step-model-fallback` listener.
 */
export function createStepFallbackHook(
  service: DecisionRoutingService,
): (
  payload: StepModelFallbackPayload,
  next: () => Promise<Readonly<ModelSelection> | undefined>,
) => Promise<Readonly<ModelSelection> | undefined> {
  return async (payload, next) => {
    const fallback = service.fallbackStepSelection(payload)
    return fallback ?? await next()
  }
}
