/**
 * Candidate catalog and capability validation through the LLM service.
 *
 * A candidate is submitted only when the provider route is registered, the
 * provider's advertised catalog lists its exact model id, and its declared
 * input modalities accept text. `resolveModelInfo()` alone is not evidence:
 * an adapter may return generic metadata for an unknown model id. The
 * configured effort must be one the target model declares; no baseline effort
 * is ever carried to another route.
 *
 * @module @deepseek-ai/dsh-decision-routing/catalog
 */

import type { Context } from '@deepseek-ai/cordis'
import type { LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { DecisionCandidateConfig } from './types.ts'

/** One reasoning effort the baseline model actually declares. */
export interface ResolvedEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}

/** One candidate that passed the catalog checks. */
export interface ResolvedCandidate {
  readonly id: string
  readonly provider: string
  readonly model: string
  readonly effort?: string
  readonly description?: string
}

/** Capabilities available to one task-start decision. */
export interface RoutingCatalog {
  /** Baseline efforts in the adapter's declared order; empty when the model declares none. */
  readonly baselineEfforts: readonly ResolvedEffort[]
  /** Allowed candidates that passed every check, in configuration order. */
  readonly candidates: readonly ResolvedCandidate[]
}

/** Whether one model declares text input, treating an absent declaration as unknown rather than negative. */
function acceptsText(info: LlmResolvedModelInfo): boolean {
  return info.inputModalities === undefined || info.inputModalities.includes('text')
}

/**
 * Resolve the baseline effort options and allowed candidates.
 * @param llm - LLM service used for exact-route capability queries.
 * @param baseline - selection the task would use without routing.
 * @param candidates - configured allowlist.
 * @param readBaselineEfforts - whether the effort judgment is enabled.
 * @param signal - cancellation and deadline shared by every lookup.
 * @returns the usable effort options and candidates.
 * @throws the caller's abort reason when the shared signal aborts.
 */
export async function resolveCatalog(
  llm: Context['llm'],
  baseline: Readonly<ModelSelection>,
  candidates: readonly DecisionCandidateConfig[],
  readBaselineEfforts: boolean,
  signal: AbortSignal,
): Promise<RoutingCatalog> {
  const baselineInfo = readBaselineEfforts
    ? await resolveInfo(llm, baseline.provider, baseline.model, signal)
    : undefined
  const listings = new Map<string, Promise<ReadonlySet<string> | undefined>>()
  const baselineEfforts = (baselineInfo?.reasoning?.efforts ?? []).map(effort => ({
    id: effort.id,
    name: effort.name,
    ...effort.description === undefined ? {} : { description: effort.description },
  }))
  const resolved = await Promise.all(candidates.map(async (candidate) => {
    const advertised = await advertisedModels(llm, candidate.provider, signal, listings)
    if (advertised === undefined || !advertised.has(candidate.model)) return undefined
    const info = await resolveInfo(llm, candidate.provider, candidate.model, signal)
    if (info === undefined || !acceptsText(info)) return undefined
    if (candidate.effort !== undefined) {
      const declared = info.reasoning?.efforts ?? []
      if (!declared.some(effort => effort.id === candidate.effort)) return undefined
    }
    return {
      id: candidate.id,
      provider: candidate.provider,
      model: candidate.model,
      ...candidate.effort === undefined ? {} : { effort: candidate.effort },
      ...candidate.description === undefined ? {} : { description: candidate.description },
    }
  }))
  signal.throwIfAborted()
  return {
    baselineEfforts,
    candidates: resolved.filter((candidate): candidate is ResolvedCandidate => candidate !== undefined),
  }
}

/**
 * Resolve one route, treating an adapter refusal as an unusable route rather
 * than a fatal error. The wait is bounded by the shared signal even when the
 * adapter ignores it, because a hung capability query must not outlive the
 * Decision deadline.
 */
async function resolveInfo(
  llm: Context['llm'],
  provider: string,
  model: string,
  signal: AbortSignal,
): Promise<LlmResolvedModelInfo | undefined> {
  try {
    return await settleWithCancellation(llm.resolveModelInfo(provider, model, signal), signal)
  } catch (error: unknown) {
    signal.throwIfAborted()
    // An adapter-owned abort that is not this caller's cancellation stays
    // fatal, so the Decision reports its own failure instead of silently
    // dropping the route.
    if (error instanceof Error && error.name === 'AbortError') throw error
    return undefined
  }
}

/**
 * Read the model ids one provider currently advertises. A registered provider
 * with an unavailable or unsupported listing yields undefined so its
 * candidates stay out of routing; catalogue membership is the only evidence
 * that the configured exact id exists.
 */
async function advertisedModels(
  llm: Context['llm'],
  provider: string,
  signal: AbortSignal,
  listings: Map<string, Promise<ReadonlySet<string> | undefined>>,
): Promise<ReadonlySet<string> | undefined> {
  const cached = listings.get(provider)
  if (cached !== undefined) return cached
  const pending = (async () => {
    if (!llm.listProviders().some(entry => entry.id === provider)) return undefined
    try {
      const models = await settleWithCancellation(Promise.resolve(llm.listModels(provider)), signal)
      return new Set(models.map(model => model.id))
    } catch {
      signal.throwIfAborted()
      return undefined
    }
  })()
  listings.set(provider, pending)
  return await pending
}

/**
 * Settle one adapter lookup, rejecting with the shared signal's reason when it
 * aborts first. A wait that aborts still absorbs its own settlement, so an
 * adapter that ignores the signal cannot stall the caller or surface an
 * unhandled rejection; a result that arrives after the abort goes to
 * `onAbandoned` so a caller-owned resource can be released instead of leaked.
 * @param work - the adapter-owned wait.
 * @param signal - cancellation and deadline shared with the caller.
 * @param onAbandoned - optional release for a value no caller will receive.
 * @returns the settled value when the wait wins.
 * @throws the shared signal's reason when it aborts first, or the adapter's own rejection.
 */
export function settleWithCancellation<T>(
  work: Promise<T>,
  signal: AbortSignal,
  onAbandoned?: (value: T) => void,
): Promise<T> {
  if (signal.aborted) {
    // Absorb the abandoned query's settlement: the caller is already gone, and
    // its late rejection must not surface as an unhandled rejection.
    void work.then((value) => { onAbandoned?.(value) }, () => undefined)
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the caller-owned AbortSignal reason.
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      if (onAbandoned !== undefined) void work.then((value) => { onAbandoned(value) }, () => undefined)
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Preserve the caller-owned AbortSignal reason.
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort)
        // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Adapter rejections may carry non-Error values.
        reject(error)
      },
    )
  })
}
