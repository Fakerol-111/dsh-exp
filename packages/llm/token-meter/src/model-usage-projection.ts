/**
 * Per-Session provider/model usage attribution for conversation queries.
 *
 * This unit is intentionally separate from `tokenUsage`: the existing projection
 * is a whole-log total with no route, while conversation views need one row per
 * actual provider/model and an explicit coverage state. It follows the same
 * settlement replacement rules and never treats missing usage as zero.
 */

import { z } from 'zod'
import { lastAssistantStreamChunk, type TokenUsage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm-retry/types'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type {
  ModelUsageBySessionProjection,
  ModelUsageCoverage,
  ModelUsageRouteProjection,
  ModelUsageUnattributedProjection,
} from './projection.ts'

interface Route {
  readonly provider: string
  readonly model: string
}

interface NormalizedUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number | undefined
  readonly cacheWriteTokens?: number | undefined
  readonly totalTokens?: number | undefined
  readonly reasoningTokens?: number | undefined
}

interface Contribution {
  readonly turn: number
  readonly step: number
  readonly route?: Route | undefined
  readonly usage?: NormalizedUsage | undefined
  readonly missingUsage: boolean
}

const routeSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
}).strict()

const usageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
}).strict()

const contributionSchema = z.object({
  turn: z.number().int().nonnegative(),
  step: z.number().int().nonnegative(),
  route: routeSchema.optional(),
  usage: usageSchema.optional(),
  missingUsage: z.boolean(),
}).strict()

const routeStateSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  uncachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative(),
  cacheReadMissing: z.number().int().nonnegative(),
  cacheWriteMissing: z.number().int().nonnegative(),
  totalMissing: z.number().int().nonnegative(),
  reasoningMissing: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  usageReports: z.number().int().nonnegative(),
  missingUsage: z.number().int().nonnegative(),
}).strict()

type RouteState = z.infer<typeof routeStateSchema>

const unattributedStateSchema = z.object({
  attempts: z.number().int().nonnegative(),
  usageReports: z.number().int().nonnegative(),
  missingUsage: z.number().int().nonnegative(),
  missingRoute: z.number().int().nonnegative(),
}).strict()

const stateSchema = z.object({
  inheritedEventCount: z.number().int().nonnegative(),
  routes: z.record(z.string(), routeStateSchema),
  order: z.array(z.string()),
  unattributed: unattributedStateSchema,
  header: routeSchema.optional(),
  retryProvider: z.string().min(1).optional(),
  last: contributionSchema.nullable(),
}).strict()

/** Persisted fold state for one Session's provider/model attribution. */
type ModelUsageState = z.infer<typeof stateSchema>
export type { ModelUsageState }

const emptyRoute = (route: Route): RouteState => ({
  provider: route.provider,
  model: route.model,
  uncachedInputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 0,
  reasoningTokens: 0,
  cacheReadMissing: 0,
  cacheWriteMissing: 0,
  totalMissing: 0,
  reasoningMissing: 0,
  attempts: 0,
  usageReports: 0,
  missingUsage: 0,
})

const routeKey = (route: Route): string => `${route.provider}\u0000${route.model}`

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function normalizeUsage(usage: TokenUsage): NormalizedUsage | undefined {
  if (!isCount(usage.inputTokens) || !isCount(usage.outputTokens)) return undefined
  if (usage.cacheReadTokens !== undefined && !isCount(usage.cacheReadTokens)) return undefined
  if (usage.cacheWriteTokens !== undefined && !isCount(usage.cacheWriteTokens)) return undefined
  if (usage.reasoningTokens !== undefined
    && (!isCount(usage.reasoningTokens) || usage.reasoningTokens > usage.outputTokens)) return undefined

  const knownPrompt = usage.inputTokens
    + (usage.cacheReadTokens ?? 0)
    + (usage.cacheWriteTokens ?? 0)
  let totalTokens: number | undefined
  if (usage.totalTokens !== undefined) {
    if (!isCount(usage.totalTokens)) return undefined
    const prompt = usage.totalTokens - usage.outputTokens
    if (!isCount(prompt) || prompt < knownPrompt) return undefined
    if (usage.cacheReadTokens !== undefined
      && usage.cacheWriteTokens !== undefined
      && prompt !== knownPrompt) return undefined
    totalTokens = usage.totalTokens
  } else if (usage.cacheReadTokens !== undefined && usage.cacheWriteTokens !== undefined) {
    const derived = knownPrompt + usage.outputTokens
    if (!isCount(derived)) return undefined
    totalTokens = derived
  }

  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens },
    ...usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens },
    ...totalTokens === undefined ? {} : { totalTokens },
    ...usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens },
  }
}

function usageOf(event: SessionEvent): TokenUsage | undefined {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  return lastAssistantStreamChunk(event.data.stream, 'usage')?.usage
}

function routeFrom(source: { provider?: string; model?: string } | undefined): Route | undefined {
  if (source?.provider === undefined || source.model === undefined) return undefined
  if (source.provider.length === 0 || source.model.length === 0) return undefined
  return { provider: source.provider, model: source.model }
}

function eventRoute(event: SessionEvent, header: Route | undefined, retryProvider: string | undefined): Route | undefined {
  if (event.type === 'assistant/message') {
    const route = routeFrom(event.data.message.source)
    if (route !== undefined) return route
  }
  const provider = retryProvider ?? header?.provider
  if (provider === undefined || header === undefined) return undefined
  return { provider, model: header.model }
}

function addContribution(state: ModelUsageState, contribution: Contribution): ModelUsageState {
  const route = contribution.route
  if (route === undefined) {
    const unattributed = { ...state.unattributed }
    unattributed.attempts += 1
    if (contribution.usage === undefined) unattributed.missingUsage += 1
    else {
      unattributed.usageReports += 1
      unattributed.missingRoute += 1
    }
    return { ...state, unattributed }
  }

  const key = routeKey(route)
  const current = state.routes[key] ?? emptyRoute(route)
  const usage = contribution.usage
  const next: RouteState = {
    ...current,
    uncachedInputTokens: current.uncachedInputTokens + (usage?.inputTokens ?? 0),
    outputTokens: current.outputTokens + (usage?.outputTokens ?? 0),
    cacheReadTokens: current.cacheReadTokens + (usage?.cacheReadTokens ?? 0),
    cacheWriteTokens: current.cacheWriteTokens + (usage?.cacheWriteTokens ?? 0),
    totalTokens: current.totalTokens + (usage?.totalTokens ?? 0),
    reasoningTokens: current.reasoningTokens + (usage?.reasoningTokens ?? 0),
    cacheReadMissing: current.cacheReadMissing + (usage?.cacheReadTokens === undefined ? 1 : 0),
    cacheWriteMissing: current.cacheWriteMissing + (usage?.cacheWriteTokens === undefined ? 1 : 0),
    totalMissing: current.totalMissing + (usage?.totalTokens === undefined ? 1 : 0),
    reasoningMissing: current.reasoningMissing + (usage?.reasoningTokens === undefined ? 1 : 0),
    attempts: current.attempts + 1,
    usageReports: current.usageReports + (usage === undefined ? 0 : 1),
    missingUsage: current.missingUsage + (usage === undefined ? 1 : 0),
  }
  const order = state.order.includes(key) ? state.order : [...state.order, key]
  return { ...state, routes: { ...state.routes, [key]: next }, order }
}

function subtractContribution(state: ModelUsageState, contribution: Contribution): ModelUsageState {
  const route = contribution.route
  if (route === undefined) {
    const unattributed = { ...state.unattributed }
    unattributed.attempts = Math.max(0, unattributed.attempts - 1)
    if (contribution.usage === undefined) unattributed.missingUsage = Math.max(0, unattributed.missingUsage - 1)
    else {
      unattributed.usageReports = Math.max(0, unattributed.usageReports - 1)
      unattributed.missingRoute = Math.max(0, unattributed.missingRoute - 1)
    }
    return { ...state, unattributed }
  }

  const key = routeKey(route)
  const current = state.routes[key]
  if (current === undefined) return state
  const usage = contribution.usage
  const next: RouteState = {
    ...current,
    uncachedInputTokens: Math.max(0, current.uncachedInputTokens - (usage?.inputTokens ?? 0)),
    outputTokens: Math.max(0, current.outputTokens - (usage?.outputTokens ?? 0)),
    cacheReadTokens: Math.max(0, current.cacheReadTokens - (usage?.cacheReadTokens ?? 0)),
    cacheWriteTokens: Math.max(0, current.cacheWriteTokens - (usage?.cacheWriteTokens ?? 0)),
    totalTokens: Math.max(0, current.totalTokens - (usage?.totalTokens ?? 0)),
    reasoningTokens: Math.max(0, current.reasoningTokens - (usage?.reasoningTokens ?? 0)),
    cacheReadMissing: Math.max(0, current.cacheReadMissing - (usage?.cacheReadTokens === undefined ? 1 : 0)),
    cacheWriteMissing: Math.max(0, current.cacheWriteMissing - (usage?.cacheWriteTokens === undefined ? 1 : 0)),
    totalMissing: Math.max(0, current.totalMissing - (usage?.totalTokens === undefined ? 1 : 0)),
    reasoningMissing: Math.max(0, current.reasoningMissing - (usage?.reasoningTokens === undefined ? 1 : 0)),
    attempts: Math.max(0, current.attempts - 1),
    usageReports: Math.max(0, current.usageReports - (usage === undefined ? 0 : 1)),
    missingUsage: Math.max(0, current.missingUsage - (usage === undefined ? 1 : 0)),
  }
  const routes = { ...state.routes }
  if (next.attempts === 0) Reflect.deleteProperty(routes, key)
  else routes[key] = next
  return { ...state, routes }
}

function coverage(attempts: number, usageReports: number): ModelUsageCoverage {
  if (attempts === 0) return 'missing'
  return attempts === usageReports ? 'complete' : 'partial'
}

function routeView(state: RouteState): ModelUsageRouteProjection {
  const completeOptional = state.missingUsage === 0
  return {
    provider: state.provider,
    model: state.model,
    uncachedInputTokens: state.uncachedInputTokens,
    outputTokens: state.outputTokens,
    ...state.cacheReadMissing === 0 && completeOptional
      ? { cacheReadTokens: state.cacheReadTokens } : {},
    ...state.cacheWriteMissing === 0 && completeOptional
      ? { cacheWriteTokens: state.cacheWriteTokens } : {},
    ...state.totalMissing === 0 && completeOptional
      ? { totalTokens: state.totalTokens } : {},
    ...state.reasoningMissing === 0 && completeOptional
      ? { reasoningTokens: state.reasoningTokens } : {},
    attempts: state.attempts,
    usageReports: state.usageReports,
    missingUsage: state.missingUsage,
    coverage: coverage(state.attempts, state.usageReports),
  }
}

const routeViewSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  uncachedInputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  attempts: z.number().int().nonnegative(),
  usageReports: z.number().int().nonnegative(),
  missingUsage: z.number().int().nonnegative(),
  coverage: z.enum(['complete', 'partial', 'missing']),
}).strict()

const viewSchema: z.ZodType<ModelUsageBySessionProjection> = z.object({
  routes: z.array(routeViewSchema),
  unattributed: unattributedStateSchema,
}).strict()

/** Projection definition for per-route usage; `stateVersion` 1. */
export const modelUsageBySessionProjectionDefinition = {
  key: 'modelUsageBySession',
  stateVersion: 1,
  stateSchema,
  init: (_header, inheritedEventCount) => ({
    inheritedEventCount,
    routes: {},
    order: [],
    unattributed: { attempts: 0, usageReports: 0, missingUsage: 0, missingRoute: 0 },
    last: null,
  }),
  apply: (state, event) => {
    if (event.seq < state.inheritedEventCount) return state
    if (event.type === 'request/header') {
      const route = routeFrom(event.data.header.config)
      const next = { ...state, ...route === undefined ? {} : { header: route } }
      delete next.retryProvider
      return next
    }
    if (event.type === 'llm/retry') {
      return { ...state, retryProvider: event.data.provider }
    }
    if (event.type === 'llm/retry-started') {
      return state.last?.turn === event.data.turn && state.last.step === event.data.step
        ? { ...state, last: null }
        : state
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state

    const sample = usageOf(event)
    const usage = sample === undefined ? undefined : normalizeUsage(sample)
    if (sample === undefined
      && state.last?.turn === event.data.turn
      && state.last.step === event.data.step) return state

    const route = eventRoute(event, state.header, state.retryProvider)
    const contribution: Contribution = {
      turn: event.data.turn,
      step: event.data.step,
      ...route === undefined ? {} : { route },
      ...usage === undefined ? {} : { usage },
      missingUsage: usage === undefined,
    }
    let next = state
    if (state.last !== null
      && state.last.turn === event.data.turn
      && state.last.step === event.data.step) {
      next = subtractContribution(next, state.last)
    }
    next = addContribution(next, contribution)
    return { ...next, last: contribution }
  },
  wire: {
    viewSchema,
    view: state => ({
      routes: state.order.flatMap((key) => {
        const route = state.routes[key]
        return route === undefined ? [] : [routeView(route)]
      }),
      unattributed: state.unattributed,
    }),
    summary: false,
  },
} satisfies ProjectionDefinition<'modelUsageBySession', ModelUsageState>

/**
 * Read the source-of-truth route rows for direct service consumers.
 * @param state - folded per-Session attribution state.
 * @returns one row per actual provider/model route in first-seen order.
 */
export function modelUsageRoutes(state: ModelUsageState): ModelUsageRouteProjection[] {
  return state.order.flatMap((key) => {
    const route = state.routes[key]
    return route === undefined ? [] : [routeView(route)]
  })
}

/**
 * Read usage that could not be attributed to a route.
 * @param state - folded per-Session attribution state.
 * @returns attempts, reports, missing usage, and missing-route counts.
 */
export function modelUsageUnattributed(state: ModelUsageState): ModelUsageUnattributedProjection {
  return state.unattributed
}

/**
 * Build the client-safe projection view.
 * @param state - folded per-Session attribution state.
 * @returns route rows plus the unattributed row.
 */
export function modelUsageView(state: ModelUsageState): ModelUsageBySessionProjection {
  return {
    routes: modelUsageRoutes(state),
    unattributed: modelUsageUnattributed(state),
  }
}
