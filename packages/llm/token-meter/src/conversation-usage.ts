/**
 * Conversation-scoped aggregation of per-Session model usage.
 *
 * The root is one conversation Session. Only `origin: 'subagent'` children with
 * a matching `parentSession` join that root; ordinary forks remain independent
 * conversations. Every participating Session reads its own projection, which
 * ignores its fork-inherited prefix, so inherited history is not billed twice.
 *
 * A child that is no longer live is read through the optional Session query
 * service, so reopening a parent still reports usage from completed children.
 */

import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentCatalogEntry } from '@deepseek-ai/dsh-subagent'
import type {
  ModelUsageBySessionProjection,
  ModelUsageCoverage,
  ModelUsageRouteProjection,
} from './projection.ts'
import type {
  ConversationUsage,
  ConversationUsageChild,
  ConversationUsageTotals,
} from './conversation-usage-types.ts'

export type {
  ConversationModelUsage,
  ConversationUsage,
  ConversationUsageChild,
  ConversationUsageTotals,
} from './conversation-usage-types.ts'

/** Live Session lookup used for the root and resident children. */
export interface ConversationUsageSessions {
  get(id: SessionId): Session | undefined
  list(): Session[]
}

/** Cold Session reader supplied by `ctx.sessionQuery` when that service is mounted. */
export interface ConversationUsageQuery {
  inspectSession<T>(sessionId: SessionId, read: (session: Session) => T, signal?: AbortSignal): Promise<T>
  listSessions(signal?: AbortSignal): Promise<readonly { readonly header: SessionHeader }[]>
}

/** Inputs for one conversation aggregation. */
export interface ConversationUsageDeps {
  /** Live Session lookup; absent means only the root and explicit catalog facts are read. */
  readonly sessions?: ConversationUsageSessions | undefined
  /** Per-Session model usage reader. */
  readonly readUsage: (session: Session) => ModelUsageBySessionProjection
  /** Optional projection snapshot source for the parent-owned subagent catalog. */
  readonly projections?: { snapshot(session: Session): { values: object } } | undefined
  /** Optional cold reader for completed, unloaded children. */
  readonly query?: ConversationUsageQuery | undefined
}

const ZERO_UNATTRIBUTED: ModelUsageBySessionProjection['unattributed'] = {
  attempts: 0,
  usageReports: 0,
  missingUsage: 0,
  missingRoute: 0,
}

function coverage(attempts: number, usageReports: number): ModelUsageCoverage {
  if (attempts === 0) return 'missing'
  return attempts === usageReports ? 'complete' : 'partial'
}

function totalsFromRoute(route: ModelUsageRouteProjection): ConversationUsageTotals {
  return {
    uncachedInputTokens: route.uncachedInputTokens,
    outputTokens: route.outputTokens,
    ...route.cacheReadTokens === undefined ? {} : { cacheReadTokens: route.cacheReadTokens },
    ...route.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: route.cacheWriteTokens },
    ...route.totalTokens === undefined ? {} : { totalTokens: route.totalTokens },
    ...route.reasoningTokens === undefined ? {} : { reasoningTokens: route.reasoningTokens },
    attempts: route.attempts,
    usageReports: route.usageReports,
    missingUsage: route.missingUsage,
    coverage: route.coverage,
  }
}

/**
 * Sum one optional bucket across two totals. A side with no attempts is
 * neutral: it must not erase a bucket that the other side reported in full.
 */
function mergeOptional(
  left: number | undefined,
  right: number | undefined,
  leftAttempts: number,
  rightAttempts: number,
): number | undefined {
  if (leftAttempts === 0) return right
  if (rightAttempts === 0) return left
  return left !== undefined && right !== undefined ? left + right : undefined
}

function mergeTotals(
  left: ConversationUsageTotals,
  right: ConversationUsageTotals,
): ConversationUsageTotals {
  const attempts = left.attempts + right.attempts
  const usageReports = left.usageReports + right.usageReports
  const cacheReadTokens = mergeOptional(left.cacheReadTokens, right.cacheReadTokens, left.attempts, right.attempts)
  const cacheWriteTokens = mergeOptional(left.cacheWriteTokens, right.cacheWriteTokens, left.attempts, right.attempts)
  const totalTokens = mergeOptional(left.totalTokens, right.totalTokens, left.attempts, right.attempts)
  const reasoningTokens = mergeOptional(left.reasoningTokens, right.reasoningTokens, left.attempts, right.attempts)
  return {
    uncachedInputTokens: left.uncachedInputTokens + right.uncachedInputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    ...cacheReadTokens === undefined ? {} : { cacheReadTokens },
    ...cacheWriteTokens === undefined ? {} : { cacheWriteTokens },
    ...totalTokens === undefined ? {} : { totalTokens },
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
    attempts,
    usageReports,
    missingUsage: left.missingUsage + right.missingUsage,
    coverage: coverage(attempts, usageReports),
  }
}

function mergeUnattributed(
  left: ModelUsageBySessionProjection['unattributed'],
  right: ModelUsageBySessionProjection['unattributed'],
): ModelUsageBySessionProjection['unattributed'] {
  return {
    attempts: left.attempts + right.attempts,
    usageReports: left.usageReports + right.usageReports,
    missingUsage: left.missingUsage + right.missingUsage,
    missingRoute: left.missingRoute + right.missingRoute,
  }
}

/** Read a parent's durable catalog only when the subagent projection is mounted. */
function catalogOf(
  session: Session,
  projections: { snapshot(session: Session): { values: object } } | undefined,
): readonly SubagentCatalogEntry[] {
  if (projections === undefined) return []
  const values = projections.snapshot(session).values
  const value = (values as Record<string, unknown>)['subagentCatalog']
  return Array.isArray(value) ? (value as unknown[]).filter(isCatalogEntry) : []
}

function isCatalogEntry(value: unknown): value is SubagentCatalogEntry {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const id = record['id']
  const mode = record['mode']
  return typeof id === 'string'
    && (mode === 'one-shot' || mode === 'continuable' || mode === 'external' || mode === 'unknown')
}

/** Catalog facts needed to classify a child without retaining Session-owned values. */
interface CatalogFact {
  readonly id: SessionId
  readonly mode: SubagentCatalogEntry['mode']
}

/** One walk position: a live Session or a persisted child read through the query service. */
interface UsageNode {
  readonly id: SessionId
  readonly catalog: readonly CatalogFact[]
}

function catalogFacts(session: Session, projections: ConversationUsageDeps['projections']): CatalogFact[] {
  return catalogOf(session, projections).map(entry => ({ id: entry.id, mode: entry.mode }))
}

/** Group live subagent children by their recorded parent. */
function liveChildrenOf(sessions: ConversationUsageSessions | undefined): Map<SessionId, Session[]> {
  const children = new Map<SessionId, Session[]>()
  if (sessions === undefined) return children
  for (const session of sessions.list()) {
    if (session.header.origin !== 'subagent' || session.header.parentSession === undefined) continue
    const list = children.get(session.header.parentSession) ?? []
    list.push(session)
    children.set(session.header.parentSession, list)
  }
  return children
}

/**
 * Group persisted subagent headers by parent. A listing failure is reported as
 * unavailable discovery rather than as an empty tree.
 */
async function persistedChildrenOf(
  query: ConversationUsageQuery | undefined,
  signal: AbortSignal | undefined,
): Promise<Map<SessionId, SessionId[]> | undefined> {
  if (query === undefined) return undefined
  let records: readonly { readonly header: SessionHeader }[]
  try {
    records = await query.listSessions(signal)
  } catch {
    signal?.throwIfAborted()
    return undefined
  }
  const children = new Map<SessionId, SessionId[]>()
  for (const { header } of records) {
    if (header.origin !== 'subagent' || header.parentSession === undefined) continue
    const list = children.get(header.parentSession) ?? []
    list.push(header.id)
    children.set(header.parentSession, list)
  }
  return children
}

function aggregateUsage(
  root: Session,
  rootUsage: ModelUsageBySessionProjection,
  children: readonly ConversationUsageChild[],
  externalUncovered: number,
  unavailableChildren: number,
  persistedDiscovery: ConversationUsage['persistedDiscovery'],
): ConversationUsage {
  const rows = new Map<string, {
    provider: string
    model: string
    root: ConversationUsageTotals
    delegated: ConversationUsageTotals
  }>()
  const add = (
    scope: 'root' | 'delegated',
    provider: string,
    model: string,
    totals: ConversationUsageTotals,
  ): void => {
    const key = `${provider}\u0000${model}`
    const current = rows.get(key) ?? {
      provider,
      model,
      root: { ...totalsFromRoute({
        provider, model, uncachedInputTokens: 0, outputTokens: 0,
        attempts: 0, usageReports: 0, missingUsage: 0, coverage: 'missing',
      }) },
      delegated: { ...totalsFromRoute({
        provider, model, uncachedInputTokens: 0, outputTokens: 0,
        attempts: 0, usageReports: 0, missingUsage: 0, coverage: 'missing',
      }) },
    }
    current[scope] = mergeTotals(current[scope], totals)
    rows.set(key, current)
  }

  for (const route of rootUsage.routes) {
    add('root', route.provider, route.model, totalsFromRoute(route))
  }
  for (const child of children) {
    if (child.mode !== 'local') continue
    for (const route of child.usage.routes) {
      add('delegated', route.provider, route.model, totalsFromRoute(route))
    }
  }

  const models = [...rows.values()]
    .sort((left, right) => left.provider.localeCompare(right.provider) || left.model.localeCompare(right.model))
    .map(row => ({
      provider: row.provider,
      model: row.model,
      ...mergeTotals(row.root, row.delegated),
      root: row.root,
      delegated: row.delegated,
    }))

  const delegatedUnattributed = children.reduce<ModelUsageBySessionProjection['unattributed']>(
    (total, child) => child.mode === 'local' ? mergeUnattributed(total, child.usage.unattributed) : total,
    ZERO_UNATTRIBUTED,
  )

  return {
    rootSessionId: root.id,
    models,
    unattributed: { root: rootUsage.unattributed, delegated: delegatedUnattributed },
    children,
    externalUncovered,
    unavailableChildren,
    persistedDiscovery,
  }
}

/**
 * Build one conversation's usage by walking live subagent children, the
 * parent-owned catalog, and—when the query service is mounted—persisted child
 * Session logs. Persisted discovery makes the totals survive child unload.
 * @param root - conversation root Session.
 * @param deps - live lookup, per-Session usage reader, catalog projections, and optional cold reader.
 * @param signal - cancellation of persisted listing and child reads.
 * @returns deterministic root/delegated model rows and coverage facts.
 */
export async function buildConversationUsage(
  root: Session,
  deps: ConversationUsageDeps,
  signal?: AbortSignal,
): Promise<ConversationUsage> {
  const { sessions, readUsage, projections, query } = deps
  const rootUsage = readUsage(root)
  const children: ConversationUsageChild[] = []
  const visited = new Set<SessionId>([root.id])
  let externalUncovered = 0
  let unavailableChildren = 0

  const liveChildren = liveChildrenOf(sessions)
  const persistedChildren = await persistedChildrenOf(query, signal)
  const persistedDiscovery = persistedChildren === undefined ? 'unavailable' : 'complete'

  const walk = async (node: UsageNode, depth: number): Promise<void> => {
    const catalogById = new Map(node.catalog.map(entry => [entry.id, entry]))
    const local = liveChildren.get(node.id) ?? []
    const persisted = persistedChildren?.get(node.id) ?? []
    const ids = new Set<SessionId>([
      ...node.catalog.map(entry => entry.id),
      ...local.map(session => session.id),
      ...persisted,
    ])
    for (const id of ids) {
      if (visited.has(id)) continue
      visited.add(id)
      const child = sessions?.get(id)
      if (child !== undefined) {
        children.push({
          sessionId: child.id,
          depth,
          mode: 'local',
          usage: readUsage(child),
        })
        await walk({ id: child.id, catalog: catalogFacts(child, projections) }, depth + 1)
        continue
      }
      if (catalogById.get(id)?.mode === 'external') {
        externalUncovered += 1
        children.push({ sessionId: id, depth, mode: 'external', usage: 'uncovered' })
        continue
      }
      if (query !== undefined) {
        try {
          const cold = await query.inspectSession(id, session => ({
            usage: readUsage(session),
            catalog: catalogFacts(session, projections),
          }), signal)
          children.push({ sessionId: id, depth, mode: 'local', usage: cold.usage })
          await walk({ id, catalog: cold.catalog }, depth + 1)
          continue
        } catch {
          signal?.throwIfAborted()
        }
      }
      unavailableChildren += 1
      children.push({ sessionId: id, depth, mode: 'unavailable', usage: 'unavailable' })
    }
  }

  await walk({ id: root.id, catalog: catalogFacts(root, projections) }, 1)
  return aggregateUsage(
    root, rootUsage, children, externalUncovered, unavailableChildren, persistedDiscovery,
  )
}
