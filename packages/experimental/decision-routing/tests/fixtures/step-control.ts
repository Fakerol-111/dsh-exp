/**
 * Test-only step lifecycle controls for the loop composition test: reject a
 * proposed step, replace the model selection while a Decision is pending, or
 * cancel the turn after a tool result. Each behavior is inert unless its
 * environment variable is set.
 */

import { existsSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { onHangStarted } from './hang-signal.ts'

export const name = 'decision-routing-step-control'

/** The selection every synchronized reselection applies. */
const RESELECTION = {
  provider: 'decision-routing-test',
  model: 'candidate-model',
  reasoningEffort: brandString<ReasoningEffortId>('low'),
} as const

/** The route the round-trip control returns to after selecting away from it. */
const RESTORED = {
  provider: 'decision-routing-test',
  model: 'baseline-model',
  reasoningEffort: brandString<ReasoningEffortId>('max'),
} as const

/** Read a non-empty environment flag. */
function env(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

export function apply(ctx: Context): void {
  // Establish a manual lock on the configured baseline before the first step.
  if (env('DECISION_ROUTING_LOCK_ON_CREATE') === '1') {
    ctx.on('agent/created', ({ agent }) => {
      const current = agent.model.current()
      if (current !== undefined) agent.model.select(current, { source: 'manual' })
    })
  }

  const rejectStep = env('DECISION_ROUTING_REJECT_STEP')
  const clearStep = env('DECISION_ROUTING_CLEAR_STEP')
  if (rejectStep !== undefined || clearStep !== undefined) {
    const target = Number(rejectStep ?? clearStep)
    const clear = clearStep !== undefined
    ctx.on('agent/pre-step', async ({ step: proposed }, next) => {
      const decision = await next()
      if (proposed !== target) return decision
      if (!clear) return { kind: 'reject' }
      return decision.kind === 'enter' ? { ...decision, messages: [] } : decision
    })
  }

  const reselectMs = env('DECISION_ROUTING_RESELECT_AFTER_TOOL_MS')
  const cancelMs = env('DECISION_ROUTING_CANCEL_AFTER_TOOL_MS')
  if (reselectMs !== undefined || cancelMs !== undefined) {
    let agent: Agent | undefined
    ctx.on('agent/created', ({ agent: created }) => { agent = created })
    let armed = false
    ctx.on('session/event', (session, event) => {
      if (armed || event.type !== 'tool/result' || agent === undefined || session !== agent.session) return
      armed = true
      if (reselectMs !== undefined) {
        setTimeout(() => { agent?.model.select(RESELECTION) }, Number(reselectMs))
      }
      if (cancelMs !== undefined) {
        setTimeout(() => { agent?.cancel({ kind: 'user' }) }, Number(cancelMs))
      }
    })
  }

  // Synchronized regression controls: act only after the Decision is
  // demonstrably pending, either a native request that reached the endpoint or
  // a capability lookup that entered its hanging branch.
  const decisionMarker = env('DECISION_ROUTING_RESELECT_ON_DECISION')
  const reselectOnHang = env('DECISION_ROUTING_RESELECT_ON_HANG') === '1'
  const cancelMarker = env('DECISION_ROUTING_CANCEL_ON_DECISION')
  const cancelAgentOnHang = env('DECISION_ROUTING_CANCEL_AGENT_ON_HANG') === '1'
  if (decisionMarker === undefined && !reselectOnHang && cancelMarker === undefined && !cancelAgentOnHang) return
  let pendingAgent: Agent | undefined
  ctx.on('agent/created', ({ agent: created }) => { pendingAgent = created })
  let acted = false
  const reselect = (roundTrip: boolean): void => {
    if (acted || pendingAgent === undefined) return
    acted = true
    pendingAgent.model.select(RESELECTION)
    if (roundTrip) pendingAgent.model.select(RESTORED)
  }
  const cancel = (): void => {
    if (acted || pendingAgent === undefined) return
    acted = true
    pendingAgent.cancel({ kind: 'user' })
  }
  const marker = decisionMarker ?? cancelMarker
  // Act shortly after the explicit in-flight signal so the recorded blocking
  // time is measurably non-zero without racing process startup.
  const ACT_DELAY_MS = 25
  if (marker !== undefined) {
    // The endpoint writes this marker when the agent_loop request arrives, so
    // the action happens while the native response is still pending.
    const roundTrip = env('DECISION_ROUTING_RESELECT_ROUND_TRIP') === '1'
    const timer = setInterval(() => {
      if (!existsSync(marker)) return
      clearInterval(timer)
      setTimeout(() => {
        if (cancelMarker !== undefined) cancel()
        else reselect(roundTrip)
      }, ACT_DELAY_MS)
    }, 5)
    timer.unref()
  }
  if (reselectOnHang) {
    onHangStarted(() => { setTimeout(() => { reselect(false) }, ACT_DELAY_MS) })
  }
  if (cancelAgentOnHang) {
    onHangStarted(() => { setTimeout(cancel, ACT_DELAY_MS) })
  }
}
